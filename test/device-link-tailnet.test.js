const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const DeviceLink = require('../src/lib/device-link');
const DevicePairing = require('../src/lib/device-pairing');
const codec = require('../src/lib/device-link-code');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');

const NAME = 'mousecrew-main.tail1234.ts.net';
const KEY = 'a'.repeat(43);
const VIEW = 'b'.repeat(43);

function fixture(t, { answer, address = `https://${NAME}` }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-link-tailnet-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keys = { list: () => [] };
  const pairing = new DevicePairing({ deviceKeys: keys });
  const calls = [];
  const resolved = [];
  const link = new DeviceLink({
    directory: dir, deviceKeys: keys, pairing,
    privateFiles: process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined,
    tailnet: { async resolve(hostname) { resolved.push(hostname); return answer; }, forget() {} },
    fetch: async (url, init) => {
      calls.push({ url, init });
      return url.endsWith('/api/group-names')
        ? { ok: true, json: async () => ({ app: 'Group' }) }
        : { ok: true, status: 200, json: async () => ({ device: { id: 'device-id', key: KEY, name: 'member' }, viewKey: VIEW }) };
    },
  });
  return { dir, link, calls, resolved, code: codec.encode(address, 'c'.repeat(24), '主设备') };
}

test('a tailnet address is asked for first, and the request keeps the name', async t => {
  const h = fixture(t, { answer: { address: '203.0.113.5', family: 4 } });
  const result = await h.link.join(h.code, 'member');
  assert.equal(result.linked, true);
  assert.deepEqual(h.resolved, [NAME]);
  assert.equal(h.calls.length, 2);
  assert.ok(h.calls[0].url.startsWith(`https://${NAME}/api/device-pair/pair`));
  assert.ok(h.calls[1].url.startsWith(`https://${NAME}/api/group-names`));
  assert.equal(typeof h.calls[0].init.dispatcher?.dispatch, 'function');
  assert.equal(h.calls[0].init.dispatcher, h.calls[1].init.dispatcher);
  assert.equal(fs.existsSync(path.join(h.dir, 'device-link.json')), true);
});

for (const code of ['tailnet_not_installed', 'tailnet_not_running', 'tailnet_not_found', 'tailnet_offline', 'tailnet_error']) {
  test(`${code}: the join fails with that code and nothing leaves the machine`, async t => {
    const h = fixture(t, { answer: { code } });
    await assert.rejects(h.link.join(h.code, 'member'), { code });
    assert.deepEqual(h.resolved, [NAME]);
    assert.equal(h.calls.length, 0);
    // 钥匙、关联记录、家桥配置一个都没写。
    assert.deepEqual(fs.readdirSync(h.dir), []);
  });
}

test('an address that is not a tailnet name connects exactly as before, without a dispatcher', async t => {
  const h = fixture(t, { answer: { address: null }, address: 'http://127.0.0.1:4321' });
  await h.link.join(h.code, 'member');
  assert.deepEqual(h.resolved, ['127.0.0.1']);
  assert.equal(h.calls.length, 2);
  assert.equal(Object.hasOwn(h.calls[0].init, 'dispatcher'), false);
});

test('a failed connection drops the cached address', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-link-tailnet-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const forgotten = [];
  const keys = { list: () => [] };
  const link = new DeviceLink({ directory: dir, deviceKeys: keys, pairing: new DevicePairing({ deviceKeys: keys }),
    privateFiles: process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined,
    tailnet: { async resolve() { return { address: '127.0.0.1', family: 4 }; }, forget(name) { forgotten.push(name); } },
    fetch: async () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); } });
  await assert.rejects(link.join(codec.encode(`https://${NAME}`, 'c'.repeat(24), '主设备'), 'member'), { code: 'unreachable' });
  assert.deepEqual(forgotten, [NAME]);
});
test('the join route answers each tailnet code as a 503 that still names the code', async t => {
  const express = require('express');
  const http = require('node:http');
  const { createDeviceLinkRouter } = require('../src/routes/device-link');
  const app = express();
  app.use(express.json());
  app.use(createDeviceLinkRouter({
    link: { async join() { throw Object.assign(new Error('refused'), { code: 'tailnet_offline' }); } },
    requireToken: (req, _res, next) => { req.mousecrewAuth = { kind: 'server' }; next(); },
  }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/device-link/join`, { method: 'POST' });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'tailnet_offline' });
});

// 递卡那条（offer）：先造一个「已经关联好」的本地状态，再让主设备那一步的地址是 ts 名字。
async function linkedFixture(t, { answer, seen, forgotten = [], answerDelay = 0, hang = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-link-offer-'));
  const server = http.createServer((req, res) => {
    req.resume();
    seen.push({ url: req.url, host: req.headers.host, authorization: req.headers.authorization });
    if (hang) return;
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"offered":true}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const address = `http://${NAME}:${server.address().port}`;
  const token = 'd'.repeat(43);
  const key = JSON.stringify({ token }) + '\n';
  const config = JSON.stringify({ kind: 'mousecrew', privateUrl: address }) + '\n';
  const record = JSON.stringify({ version: 1, address, name: 'member', mainName: '主设备', deviceId: 'device-id',
    viewKey: VIEW, memberViewKey: VIEW, keyFingerprint: crypto.createHash('sha256').update(key).digest('hex'),
    configFingerprint: crypto.createHash('sha256').update(config).digest('hex'), createdAt: new Date().toISOString() }) + '\n';
  for (const [name, content] of [['hub-device-key.json', key], ['home-bridge.json', config], ['device-link.json', record]]) {
    fs.writeFileSync(path.join(dir, name), content, { mode: 0o600 });
  }
  const resolved = [];
  const link = new DeviceLink({ directory: dir, deviceKeys: { list: () => [] }, pairing: new DevicePairing({ deviceKeys: { list: () => [] } }),
    privateFiles: process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined,
    tailnet: { async resolve(hostname) {
      resolved.push(hostname);
      if (answerDelay) await new Promise(resolve => setTimeout(resolve, answerDelay));
      return answer;
    }, forget(name) { forgotten.push(name); } } });
  return { dir, link, resolved, server, token, address, forgotten };
}

test('an offer asks the tailnet first and keeps the name when it reaches the main device', async t => {
  const seen = [];
  const h = await linkedFixture(t, { answer: { address: '127.0.0.1', family: 4 }, seen });
  assert.deepEqual(await h.link.offer('http://127.0.0.1:9'), { offered: true });
  assert.deepEqual(h.resolved, [NAME]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/api/device-offers');
  assert.equal(seen[0].host, `${NAME}:${h.server.address().port}`);
  assert.equal(seen[0].authorization, `Bearer ${h.token}`);
});

for (const code of ['tailnet_not_installed', 'tailnet_not_running', 'tailnet_not_found', 'tailnet_offline', 'tailnet_error']) {
  test(`${code}: the offer is refused with that code and the key stays on this machine`, async t => {
    const seen = [];
    const h = await linkedFixture(t, { answer: { code }, seen });
    const error = await h.link.offer('http://127.0.0.1:9').then(() => null, reason => reason);
    assert.equal(error?.code, code);
    assert.equal(String(error?.message).includes(h.token), false);
    assert.deepEqual(h.resolved, [NAME]);
    assert.deepEqual(seen, []);
  });
}

test('an offer whose resolved address refuses the connection forgets the original name', async t => {
  const seen = [];
  const h = await linkedFixture(t, { answer: { address: '127.0.0.1', family: 4 }, seen });
  h.server.closeAllConnections();
  await new Promise(resolve => h.server.close(resolve));
  await assert.rejects(h.link.offer('http://127.0.0.1:9'), { code: 'unreachable' });
  assert.deepEqual(h.forgotten, [NAME]);
});

test('every offer code refuses before connecting, even when the system resolver would reach the master', async t => {
  const seen = [];
  const h = await linkedFixture(t, { answer: { address: null }, seen });
  const lookups = routeSystemResolverToLocalhost(t);
  let connections = 0;
  h.server.on('connection', () => { connections += 1; });
  // 对照：同一个名字，按名字连确实到得了这个假主设备。
  const control = await new Promise(resolve => {
    http.get({ host: NAME, port: h.server.address().port, path: '/api/device-offers', agent: false }, response => {
      response.resume(); response.on('end', () => resolve(response.statusCode));
    }).on('error', error => resolve(error.code));
  });
  assert.equal(control, 200);
  assert.ok(connections >= 1);
  assert.ok(lookups.count >= 1);
  h.server.closeAllConnections?.();
  connections = 0;
  lookups.count = 0;
  seen.length = 0;

  for (const code of ['tailnet_not_installed', 'tailnet_not_running', 'tailnet_not_found', 'tailnet_offline', 'tailnet_error']) {
    const f = await linkedFixture(t, { answer: { code }, seen });
    let own = 0;
    f.server.on('connection', () => { own += 1; });
    const error = await f.link.offer('http://127.0.0.1:9').then(() => null, reason => reason);
    assert.equal(error?.code, code);
    assert.equal(own, 0, `${code}：这台主设备一个连接都不该收到`);
  }
  assert.equal(connections, 0, '问不到地址时一个连接都不该开');
  assert.equal(lookups.count, 0, '问不到地址时一次系统解析都不该发生');
  assert.deepEqual(seen, [], '问不到地址时一个请求（连钥匙）都不该到主设备');
});

// 让系统的 DNS 把 tailnet 名字指到本机这个假主设备：这样「问不到就不发」才是真断言——
// 名字本来解析不到，按名字照发也到不了它，那种断言是空的。
function routeSystemResolverToLocalhost(t) {
  const dns = require('node:dns');
  const original = dns.lookup;
  const calls = { count: 0 };
  dns.lookup = function (hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    if (hostname !== NAME) return original.call(dns, hostname, options, callback);
    calls.count += 1;
    if (options && options.all) return process.nextTick(() => callback(null, [{ address: '127.0.0.1', family: 4 }]));
    return process.nextTick(() => callback(null, '127.0.0.1', 4));
  };
  t.after(() => { dns.lookup = original; });
  return calls;
}

// 桌面那一头：真 DeviceLinkService 问本机后台（真路由、真 DeviceLink）。
async function desktopOver(t, link) {
  const express = require('express');
  const DeviceLinkService = require('../desktop/main/DeviceLinkService');
  const { createDeviceLinkRouter } = require('../src/routes/device-link');
  const app = express();
  app.use(express.json());
  app.use(createDeviceLinkRouter({ link,
    requireToken: (req, _res, next) => { req.mousecrewAuth = { kind: 'server' }; next(); } }));
  const local = http.createServer(app);
  await new Promise(resolve => local.listen(0, '127.0.0.1', resolve));
  t.after(async () => { local.closeAllConnections(); await new Promise(resolve => local.close(resolve)); });
  return new DeviceLinkService({ server: {
    connection: () => ({ baseUrl: `http://127.0.0.1:${local.address().port}`, token: 'desktop-token' }) } });
}

test('the desktop waits out the backend\'s slowest offer: address just before its deadline, request times out', async t => {
  const deadline = require('../kit/core/tailnet/deviceLinkDeadline');
  const { COMMAND_TIMEOUT_MS } = require('../kit/core/tailnet/TailscaleCommand');
  const seen = [];
  // 最慢的一趟：假 Tailscale 命令走到自己时限那一刻才答出地址，主设备那头收到请求就不答，
  // 后台自己的 10 秒先收手 ⇒ 它回的是「连不上主设备」那个码，不是「后台没回话」。
  // 问地址放在时限那一刻（比真实最慢再悲观一点）：这样「两段之和」本身不够，那段余量才咬得住。
  const h = await linkedFixture(t, { answer: { address: '127.0.0.1', family: 4 },
    answerDelay: COMMAND_TIMEOUT_MS, seen, hang: true });
  const desktop = await desktopOver(t, h.link);
  const started = Date.now();
  const error = await desktop.request('POST', '/api/device-link/offer', { address: 'http://127.0.0.1:9' })
    .then(() => null, reason => reason);
  const elapsed = Date.now() - started;
  assert.equal(error?.code, 'unreachable');
  assert.ok(elapsed > COMMAND_TIMEOUT_MS + deadline.REQUEST_TIMEOUT_MS,
    `最慢那一趟比两段之和还晚一点（${elapsed}ms），桌面不该先收手`);
  assert.ok(elapsed < deadline.OFFER_BUDGET_MS, `要在桌面期限之内答完（${elapsed}ms）`);
  assert.equal(seen.length, 1, '递卡请求发出去了，只是主设备没答');
});

test('the desktop keeps the tailnet code when the address lookup itself times out', async t => {
  const seen = [];
  const h = await linkedFixture(t, { answer: { code: 'tailnet_error' }, seen });
  const desktop = await desktopOver(t, h.link);
  const error = await desktop.request('POST', '/api/device-link/offer', { address: 'http://127.0.0.1:9' })
    .then(() => null, reason => reason);
  assert.equal(error?.code, 'tailnet_error');
  assert.deepEqual(seen, [], '问不到地址时一个请求都不该到主设备');
});
