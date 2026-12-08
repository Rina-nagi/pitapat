const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const PhoneKeyStore = require('../src/lib/phone-keys');
const PhonePush = require('../src/lib/phone-push');
const assertPrivateFile = require('./assert-private-file');
const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');
const { createRequireToken } = require('../src/lib/require-token');
const { createApiV1 } = require('../src/lib/api-v1');
const { createPhoneRouter } = require('../src/routes/phone');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// 假 pi 把临时目录当工作目录，产品的 stop()/destroyAll() 只发信号不等它退：Windows 上
// 进程还活着那个目录就删不掉（EBUSY rmdir）。收尾要自己等它 exit。
function waitForExit(proc, timeoutMs) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(
      `fake pi child ${proc.pid} still running after ${timeoutMs}ms`)), timeoutMs);
    proc.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

function subscriptionKeys() {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    p256dh: ecdh.getPublicKey(null, 'uncompressed').toString('base64url'),
    auth: crypto.randomBytes(16).toString('base64url'),
  };
}

function fakePush() {
  const calls = [];
  let generated = 0;
  return {
    calls,
    get generated() { return generated; },
    generateVAPIDKeys() {
      generated += 1;
      return { publicKey: 'vapid-public', privateKey: 'vapid-private' };
    },
    sendNotification(subscription, payload, options) {
      calls.push({ subscription, payload: JSON.parse(payload), options });
      return Promise.resolve({ statusCode: 201 });
    },
  };
}

async function start(app, t) {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function call(base, method, route, body, token, agent = null) {
  const response = await fetch(base + route, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      Authorization: `Bearer ${token}`,
      ...(agent ? { 'X-Mousecrew-Agent': agent } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let parsed = null;
  try { parsed = await response.json(); } catch { /* empty response */ }
  return { response, body: parsed };
}

function pair(store, name) {
  const code = store.createCode().code;
  const subscription = {
    endpoint: `https://push.example/${name}`,
    keys: subscriptionKeys(),
    contact: 'https://phone.example',
  };
  return {
    ...store.pair(code, name),
    subscription,
    pushBody: { subscription: { endpoint: subscription.endpoint, keys: subscription.keys }, contact: subscription.contact },
  };
}

test('VAPID 0640 refuses the saved key instead of generating a replacement', {
  skip: process.platform === 'win32' && 'phone-push.readKeys uses ACLs on win32; 0640 is POSIX-only',
}, t => {
  const dir = tempDir('vapid-0640-'), tokenFile = path.join(dir, 'auth.json'), file = path.join(dir, 'vapid.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const phoneKeys = new PhoneKeyStore({ file: path.join(dir, 'phones.json') });
  new PhonePush({ tokenFile, phoneKeys, push: fakePush() }).publicKey();
  const before = fs.readFileSync(file), push = fakePush();
  fs.chmodSync(file, 0o640);
  assert.throws(() => new PhonePush({ tokenFile, phoneKeys, push }).publicKey(), /permissions must be 0600/);
  assert.equal(push.generated, 0);
  assert.equal(Buffer.compare(fs.readFileSync(file), before), 0);
});

test('VAPID EIO leaves the original file unchanged and removes the temporary file', t => {
  const dir = tempDir('vapid-eio-'), tokenFile = path.join(dir, 'auth.json'), file = path.join(dir, 'vapid.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const phoneKeys = new PhoneKeyStore({ file: path.join(dir, 'phones.json') });
  const service = new PhonePush({ tokenFile, phoneKeys, push: fakePush() });
  const publicKey = service.publicKey(), before = fs.readFileSync(file);
  t.mock.method(fs, 'fsyncSync', () => { throw Object.assign(new Error('forced file flush failure'), { code: 'EIO' }); });
  assert.throws(() => service.writeKeys({ publicKey: 'replacement-public', privateKey: 'replacement-private' }), { code: 'EIO' });
  assert.equal(Buffer.compare(fs.readFileSync(file), before), 0);
  assert.deepEqual(fs.readdirSync(dir), ['vapid.json']);
  assert.equal(new PhonePush({ tokenFile, phoneKeys, push: fakePush() }).publicKey() === publicKey, true);
});

test('VAPID Users:R refuses the saved key instead of generating a replacement', {
  skip: process.platform !== 'win32' && 'phone-push.readKeys calls the shared ACL reader only on win32',
}, t => {
  const dir = tempDir('vapid-users-'), tokenFile = path.join(dir, 'auth.json'), file = path.join(dir, 'vapid.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const phoneKeys = new PhoneKeyStore({ file: path.join(dir, 'phones.json') });
  new PhonePush({ tokenFile, phoneKeys, push: fakePush() }).publicKey();
  const before = fs.readFileSync(file), push = fakePush();
  new WindowsAclFixture().grantRead(file, 'S-1-5-32-545');
  assert.throws(() => new PhonePush({ tokenFile, phoneKeys, push }).publicKey(), { code: 'PRIVATE_FILE_UNSAFE' });
  assert.equal(push.generated, 0);
  assert.equal(Buffer.compare(fs.readFileSync(file), before), 0);
});

test('VAPID Windows write flushes successfully and reloads without generating a new key', {
  skip: process.platform !== 'win32' && 'phone-push.writeKeys uses Windows directory and file ACL checks only on win32',
}, t => {
  const root = tempDir('vapid-windows-write-'), directory = path.join(root, 'keys'), tokenFile = path.join(directory, 'auth.json');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const acl = new WindowsAclFixture();
  acl.grantRead(root, 'S-1-5-32-545');
  const phoneKeys = new PhoneKeyStore({ file: path.join(directory, 'phones.json') });
  const publicKey = new PhonePush({ tokenFile, phoneKeys, push: fakePush() }).publicKey();
  const push = fakePush();
  assert.equal(new PhonePush({ tokenFile, phoneKeys, push }).publicKey() === publicKey, true);
  assert.equal(push.generated, 0);
  assert.equal(acl.read(directory).protected, true);
  assertPrivateFile(path.join(directory, 'vapid.json'));
});

test('VAPID keys persist beside the token with private permissions', () => {
  const dir = tempDir('mousecrew-push-vapid-');
  const tokenFile = path.join(dir, 'auth.json');
  const store = new PhoneKeyStore({ file: path.join(dir, 'phones.json') });
  const firstPush = fakePush();
  const first = new PhonePush({ tokenFile, phoneKeys: store, push: firstPush });
  assert.equal(first.publicKey(), 'vapid-public');
  assert.equal(firstPush.generated, 1);
  assertPrivateFile(path.join(dir, 'vapid.json'), () => {
    assert.equal(fs.statSync(path.join(dir, 'vapid.json')).mode & 0o777, 0o600);
  });

  const secondPush = fakePush();
  const second = new PhonePush({ tokenFile, phoneKeys: store, push: secondPush });
  assert.equal(second.publicKey(), 'vapid-public');
  assert.equal(secondPush.generated, 0, 'a restart reads the existing key pair');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('VAPID generation is not cached before persistence succeeds', () => {
  const dir = tempDir('mousecrew-push-vapid-failure-');
  const tokenFile = path.join(dir, 'auth.json');
  const store = new PhoneKeyStore({ file: path.join(dir, 'phones.json') });
  const failed = new PhonePush({ tokenFile, phoneKeys: store, push: fakePush() });
  const writeKeys = failed.writeKeys.bind(failed);
  let failOnce = true;
  failed.writeKeys = (keys) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('ENOSPC');
    }
    return writeKeys(keys);
  };
  assert.throws(() => failed.publicKey(), /ENOSPC/);
  assert.equal(failed.keys, null);
  assert.equal(failed.publicKey(), 'vapid-public');
  assert.equal(fs.existsSync(path.join(dir, 'vapid.json')), true);

  const recovered = new PhonePush({ tokenFile, phoneKeys: store, push: fakePush() });
  assert.equal(recovered.publicKey(), 'vapid-public');
  assert.deepEqual(new PhonePush({ tokenFile, phoneKeys: store, push: fakePush() }).vapidKeys(), {
    publicKey: 'vapid-public', privateKey: 'vapid-private',
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('push endpoints require a phone key and replace/revoke the phone-owned subscription', async (t) => {
  const dir = tempDir('mousecrew-push-http-');
  const authFile = path.join(dir, 'auth.json');
  fs.writeFileSync(authFile, JSON.stringify({ token: 'desktop-token' }), { mode: 0o600 });
  const store = new PhoneKeyStore({ file: path.join(dir, 'phones.json') });
  const paired = pair(store, '手机');
  const push = new PhonePush({ tokenFile: authFile, phoneKeys: store, push: fakePush() });
  const gate = createRequireToken({
    loadToken: () => 'desktop-token', phoneKeys: store,
  });
  const requireToken = (req, res, next) => gate(req, res, req.path) && next();
  const app = express();
  app.use(express.json());
  app.use(createApiV1());
  app.use(createPhoneRouter({ phoneKeys: store, phonePush: push, requireToken }));
  const base = await start(app, t);

  const desktop = await call(base, 'GET', '/api/phone/push', undefined, 'desktop-token');
  assert.equal(desktop.response.status, 403);
  assert.deepEqual(desktop.body, { error: 'phone key required' });
  const before = await call(base, 'GET', '/api/v1/phone/push', undefined, paired.token);
  assert.equal(before.response.status, 200);
  assert.deepEqual(before.body, { publicKey: 'vapid-public', enabled: false });

  const invalid = await call(base, 'PUT', '/api/v1/phone/push', {
    subscription: { endpoint: 'http://push.example', keys: { p256dh: 'p', auth: 'a' } },
    contact: 'https://phone.example',
  }, paired.token);
  assert.equal(invalid.response.status, 400);
  const invalidCrypto = await call(base, 'PUT', '/api/v1/phone/push', {
    subscription: {
      endpoint: 'https://push.example/invalid-crypto',
      keys: { p256dh: 'garbage', auth: 'also-garbage' },
    },
    contact: 'https://phone.example',
  }, paired.token);
  assert.equal(invalidCrypto.response.status, 400);
  const invalidAuth = await call(base, 'PUT', '/api/v1/phone/push', {
    subscription: {
      endpoint: 'https://push.example/invalid-auth',
      keys: { p256dh: paired.subscription.keys.p256dh, auth: 'short' },
    },
    contact: 'https://phone.example',
  }, paired.token);
  assert.equal(invalidAuth.response.status, 400);
  const invalidPoint = await call(base, 'PUT', '/api/v1/phone/push', {
    subscription: {
      endpoint: 'https://push.example/invalid-point',
      keys: { p256dh: Buffer.alloc(65, 0).toString('base64url'), auth: paired.subscription.keys.auth },
    },
    contact: 'https://phone.example',
  }, paired.token);
  assert.equal(invalidPoint.response.status, 400);
  assert.equal(store.pushSubscription(paired.phone.id), null);
  const first = await call(base, 'PUT', '/api/v1/phone/push', paired.pushBody, paired.token);
  assert.equal(first.response.status, 204);
  const replacement = { ...paired.subscription, endpoint: 'https://push.example/replacement' };
  const replacementBody = { subscription: { endpoint: replacement.endpoint, keys: replacement.keys }, contact: replacement.contact };
  const second = await call(base, 'PUT', '/api/v1/phone/push', replacementBody, paired.token);
  assert.equal(second.response.status, 204);
  assert.deepEqual(store.pushSubscription(paired.phone.id), replacement);
  assert.deepEqual(new PhoneKeyStore({ file: path.join(dir, 'phones.json') })
    .pushSubscription(paired.phone.id), replacement);

  const desktopDelete = await call(base, 'DELETE', '/api/phone/push', undefined, 'desktop-token');
  assert.equal(desktopDelete.response.status, 403);
  const deleted = await call(base, 'DELETE', '/api/v1/phone/push', undefined, paired.token);
  assert.equal(deleted.response.status, 204);
  const repeated = await call(base, 'DELETE', '/api/v1/phone/push', undefined, paired.token);
  assert.equal(repeated.response.status, 204);
  assert.deepEqual((await call(base, 'GET', '/api/v1/phone/push', undefined, paired.token)).body,
    { publicKey: 'vapid-public', enabled: false });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('push targets use the real App connection, keep payloads private, and retire 410 subscriptions', async t => {
  const dir = tempDir('mousecrew-push-send-');
  const store = new PhoneKeyStore({ file: path.join(dir, 'phones.json') });
  const connected = pair(store, 'connected');
  const offline = pair(store, 'offline');
  store.savePushSubscription(connected.phone.id, connected.subscription);
  store.savePushSubscription(offline.phone.id, offline.subscription);
  const gate = createRequireToken({ loadToken: () => 'desktop-token', phoneKeys: store });
  const app = express();
  app.use(createApiV1());
  app.get('/api/agents/events', (req, res) => {
    if (!gate(req, res, req.path)) return;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"connected"}\n\n');
  });
  const base = await start(app, t);
  let stream = null;
  await new Promise((resolve, reject) => {
    const request = http.get(`${base}/api/v1/agents/events`, {
      headers: { Authorization: `Bearer ${connected.token}` },
    }, response => {
      stream = response;
      response.once('data', resolve);
    });
    request.once('error', reject);
  });
  assert.equal(store.listForDesktop().find(phone => phone.id === connected.phone.id).connected, true);
  const calls = [];
  const logEntries = [];
  const push = new PhonePush({
    tokenFile: path.join(dir, 'auth.json'),
    phoneKeys: store,
    logbook: { append(entry) { logEntries.push(entry); } },
    push: {
      generateVAPIDKeys: () => ({ publicKey: 'pub', privateKey: 'priv' }),
      sendNotification: async (...args) => {
        calls.push(args);
        const error = new Error('gone');
        error.statusCode = 410;
        throw error;
      },
    },
  });
  await push.notify('approval', 'window-a', 'Window A');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0].endpoint, offline.subscription.endpoint);
  assert.deepEqual(JSON.parse(calls[0][1]), {
    kind: 'approval', windowId: 'window-a', title: 'Window A', body: '等你确认',
  });
  assert.deepEqual(Object.keys(JSON.parse(calls[0][1])).sort(), ['body', 'kind', 'title', 'windowId']);
  assert.equal(calls[0][2].TTL, 86400);
  assert.equal(store.pushSubscription(offline.phone.id), null);
  assert.ok(!JSON.stringify(calls).includes('message text'));
  assert.ok(logEntries.every(entry => !/endpoint|p256dh|privateKey|publicKey/.test(entry.text)));

  store.savePushSubscription(offline.phone.id, offline.subscription);
  const replyCalls = [];
  const successfulPush = new PhonePush({
    tokenFile: path.join(dir, 'auth.json'),
    phoneKeys: store,
    push: {
      generateVAPIDKeys: () => ({ publicKey: 'pub', privateKey: 'priv' }),
      sendNotification: async (...args) => {
        replyCalls.push(args);
        return { statusCode: 201 };
      },
    },
  });
  await successfulPush.notify('reply', 'window-a', 'Window A', 'reply text');
  assert.deepEqual(JSON.parse(replyCalls[0][1]), {
    kind: 'reply', windowId: 'window-a', title: 'Window A', body: 'reply text',
  });
  assert.equal(replyCalls[0][2].topic, 'window-a');
  assert.equal(replyCalls[0][2].urgency, 'normal');
  assert.equal(replyCalls[0][2].TTL, 86400);

  const reported = await successfulPush.notify(
    'report', '', 'App 后台', '后台卡死已重起。请打开 App', [], 'notice-report-1',
  );
  assert.equal(replyCalls.length, 3);
  assert.deepEqual(new Set(replyCalls.slice(1).map(call => call[0].endpoint)),
    new Set([connected.subscription.endpoint, offline.subscription.endpoint]));
  for (const call of replyCalls.slice(1)) {
    assert.deepEqual(JSON.parse(call[1]), {
      kind: 'report', windowId: '', title: 'App 后台', body: '后台卡死已重起。请打开 App',
      notificationId: 'notice-report-1',
    });
    assert.equal(call[2].topic, 'notice-report-1');
  }
  assert.deepEqual(reported, { targets: 2 });
  await successfulPush.notify('approval', 'window-a', 'Window A');
  assert.equal(replyCalls.length, 4);
  assert.equal(replyCalls[3][0].endpoint, offline.subscription.endpoint);
  await successfulPush.notify('order_review', 'ORD-7', 'ORD-7 等你验收', 'ORD-7 等你验收：改登录页', [], 'order-review-ORD-7');
  assert.equal(replyCalls.length, 5);
  assert.deepEqual(JSON.parse(replyCalls[4][1]), {
    kind: 'order_review', orderId: 'ORD-7', title: 'ORD-7 等你验收', body: 'ORD-7 等你验收：改登录页',
    notificationId: 'order-review-ORD-7',
  });
  assert.equal(replyCalls[4][2].topic, 'order-review-ORD-7');

  const closed = new Promise(resolve => stream.once('close', resolve));
  stream.destroy();
  await closed;
  for (let i = 0; i < 5 && store.listForDesktop().find(phone => phone.id === connected.phone.id).connected; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  const afterDisconnect = await successfulPush.notify('reply', 'window-a', 'Window A', 'after disconnect');
  assert.deepEqual(afterDisconnect, { targets: 2 });
  assert.deepEqual(new Set(replyCalls.slice(4).map(call => call[0].endpoint)),
    new Set([connected.subscription.endpoint, offline.subscription.endpoint]));

  let failureCalls = 0;
  const failurePush = new PhonePush({
    tokenFile: path.join(dir, 'auth.json'),
    phoneKeys: store,
    push: {
      generateVAPIDKeys: () => ({ publicKey: 'pub', privateKey: 'priv' }),
      sendNotification: async () => {
        failureCalls += 1;
        const error = new Error('temporary');
        error.statusCode = 500;
        throw error;
      },
    },
  });
  const failed = await failurePush.notify('reply', 'window-a', 'Window A');
  assert.deepEqual(failed, { targets: 0 });
  assert.equal(failureCalls, 2, 'each offline phone is attempted once without retry');
  assert.ok(store.pushSubscription(offline.phone.id), 'temporary failure keeps the subscription');

  const missingPush = new PhonePush({
    tokenFile: path.join(dir, 'auth.json'), phoneKeys: store,
    push: {
      generateVAPIDKeys: () => ({ publicKey: 'pub', privateKey: 'priv' }),
      sendNotification: async () => ({ statusCode: 404 }),
    },
  });
  await missingPush.notify('reply', 'window-a', 'Window A');
  assert.equal(store.pushSubscription(offline.phone.id), null, '404 retires the subscription');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('reply push bodies summarize text without exposing markdown or breaking Unicode', async () => {
  const dir = tempDir('mousecrew-push-summary-');
  const store = new PhoneKeyStore({ file: path.join(dir, 'phones.json') });
  const paired = pair(store, 'offline');
  store.savePushSubscription(paired.phone.id, paired.subscription);
  const payloads = [];
  const logs = [];
  const push = new PhonePush({
    tokenFile: path.join(dir, 'auth.json'), phoneKeys: store,
    logbook: { append(entry) { logs.push(entry.text); } },
    push: {
      generateVAPIDKeys: () => ({ publicKey: 'pub', privateKey: 'priv' }),
      sendNotification: async (_subscription, payload) => {
        payloads.push(JSON.parse(payload));
        return { statusCode: 201 };
      },
    },
  });

  await push.notify(
    'reply', 'window-a', 'Window A',
    '  # 标题\n- **你好** __世界__ `代码`\n> [链接](https://example.test)\n10. 继续',
  );
  assert.equal(payloads.at(-1).body, '标题 你好 世界 代码 链接 继续');

  await push.notify('reply', 'window-a', 'Window A', '前文\n```js\nsecret()\n```\n后文');
  assert.equal(payloads.at(-1).body, '前文 [代码] 后文');

  const exactlyEighty = '字'.repeat(80);
  await push.notify('reply', 'window-a', 'Window A', exactlyEighty);
  assert.equal(payloads.at(-1).body, exactlyEighty);

  await push.notify('reply', 'window-a', 'Window A', `${'字'.repeat(80)}后`);
  assert.equal(payloads.at(-1).body, `${'字'.repeat(79)}…`);
  assert.equal([...payloads.at(-1).body].length, 80);

  await push.notify('reply', 'window-a', 'Window A', `${'字'.repeat(78)}😀后后`);
  assert.equal(payloads.at(-1).body, `${'字'.repeat(78)}😀…`);

  await push.notify('reply', 'window-a', 'Window A', '', [{ name: 'photo.png' }]);
  assert.equal(payloads.at(-1).body, '发来了附件');

  await push.notify('reply', 'window-a', 'Window A', '**__`');
  assert.equal(payloads.at(-1).body, '回你了');

  const privateReply = 'reply-log-only-secret **visible**';
  await push.notify('reply', 'window-a', 'Window A', privateReply);
  const privateReplyBody = payloads.at(-1).body;
  assert.equal(privateReplyBody, 'reply-log-only-secret visible');
  assert.ok(logs.every(text => !text.includes(privateReply)));
  assert.ok(logs.every(text => !text.includes(privateReplyBody)));

  await push.notify('approval', 'window-a', 'Window A', 'secret reply', [{ name: 'private.txt' }]);
  assert.equal(payloads.at(-1).body, '等你确认');
  await push.notify('login', 'window-a', 'Window A');
  assert.deepEqual(payloads.at(-1), {
    kind: 'login', windowId: 'window-a', title: 'Window A', body: 'Window A 需要重新登录',
  });
  assert.ok(logs.every(text => !text.includes('secret reply')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a late 410 cannot remove a replacement subscription', async () => {
  const dir = tempDir('mousecrew-push-race-');
  const store = new PhoneKeyStore({ file: path.join(dir, 'phones.json') });
  const paired = pair(store, '手机');
  store.savePushSubscription(paired.phone.id, paired.subscription);
  let finishOldPush;
  const push = new PhonePush({
    tokenFile: path.join(dir, 'auth.json'), phoneKeys: store,
    push: {
      generateVAPIDKeys: () => ({ publicKey: 'pub', privateKey: 'priv' }),
      sendNotification: async () => new Promise((resolve, reject) => {
        finishOldPush = () => {
          const error = new Error('gone');
          error.statusCode = 410;
          reject(error);
        };
      }),
    },
  });
  const pending = push.notify('reply', 'window-a', 'Window A');
  await new Promise(resolve => setImmediate(resolve));
  const replacement = { ...paired.subscription, endpoint: 'https://push.example/replacement' };
  store.savePushSubscription(paired.phone.id, replacement);
  finishOldPush();
  await pending;
  assert.deepEqual(store.pushSubscription(paired.phone.id), replacement);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a real fake Pi process keeps approval notifications through allow, deny, and process cancellation', async t => {
  const { build } = require('../src/server');
  const { normalizeAgent } = require('../src/config');
  const dir = tempDir('mousecrew-pi-approval-notice-');
  const tokenFile = path.join(dir, 'auth.json');
  const capture = path.join(dir, 'pi-input.jsonl');
  const fakePi = path.join(dir, 'fake-pi.cjs');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'desktop-token' }), { mode: 0o600 });
  fs.writeFileSync(fakePi, `#!/usr/bin/env node
const fs = require('node:fs');
const capture = process.env.CAPTURE;
const say = value => process.stdout.write(JSON.stringify(value) + '\\n');
const approval = (id, title, input) => say({
  type: 'extension_ui_request', id, method: 'confirm',
  title: JSON.stringify({ type: 'mousecrew_approval', source: 'builtin', tool: 'bash', title, input }),
});
let buffer = '';
let prompted = false;
process.stdin.on('data', raw => {
  buffer += raw.toString();
  let newline;
  while ((newline = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    fs.appendFileSync(capture, line + '\\n');
    const event = JSON.parse(line);
    if (event.type === 'get_state') {
      say({ type: 'response', command: 'get_state', success: true,
        data: { sessionId: 'approval-live', isStreaming: false } });
    } else if (event.type === 'prompt' && !prompted) {
      prompted = true;
      say({ type: 'agent_start' });
      approval('approval-1', '执行部署命令', '输入-不该出现-7Q3');
      approval('approval-2', '发消息', '{}');
    } else if (event.type === 'extension_ui_response' && event.id === 'approval-2') {
      approval('approval-3', '删除临时文件', '{}');
    }
  }
});
`, { mode: 0o755 });
  const pushes = [];
  const phonePush = { notify: async (...args) => { pushes.push(args); return { targets: 1 }; } };
  const raw = {
    id: 'pi-side', displayName: '前端副窗', workspace: 'front', transport: 'local', runner: 'pi',
    workDir: dir, repos: [], side: { parent: 'front-main' },
    pi: { provider: 'provider-a', model: 'model-a', command: [process.execPath, fakePi],
      sessionDir: path.join(dir, 'sessions'), extensions: [], args: [], env: { CAPTURE: capture } },
  };
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'db.sqlite'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'), tokenFile,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false }, workspaces: [{ id: 'front', workDir: dir }],
  };
  const ctx = build({ config, agents: [normalizeAgent(raw, config.workspaces)] }, { phonePush });
  const base = await start(ctx.app, t);
  const deliveries = [];
  ctx.manager.sendBackgroundMessage = async (...args) => deliveries.push(args);
  const runtime = ctx.manager.runtime('pi-side');
  const notifications = async () => (await call(
    base, 'GET', '/api/user-notifications', undefined, 'desktop-token',
  )).body.notifications;
  const waitFor = async predicate => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const value = await predicate();
      if (value) return value;
      if (Date.now() >= deadline) return null;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  try {
    const started = await call(base, 'POST', '/api/agent/pi-side/chat', { message: 'start approvals' }, 'desktop-token');
    assert.equal(started.response.status, 200);
    let approval = await waitFor(async () => (await notifications())
      .find(item => item.kind === 'approval' && item.body === '在等你批准 2 件'));
    assert.ok(approval, JSON.stringify(await notifications()));
    assert.equal(JSON.stringify(approval).includes('输入-不该出现-7Q3'), false);
    assert.equal(approval.closed, false);
    const notificationId = approval.id;
    assert.equal(deliveries.length, 0);
    assert.equal(pushes.filter(args => args[0] === 'approval').length, 2);

    assert.equal(runtime.answerApproval('approval-1', 'allow').ok, true);
    approval = await waitFor(async () => (await notifications()).find(item => item.id === notificationId
      && item.body === '在等你批准：发消息'));
    assert.ok(approval);
    assert.equal(approval.revision, 3);
    assert.equal(approval.closed, false);

    assert.equal(runtime.answerApproval('approval-2', 'deny').ok, true);
    approval = await waitFor(async () => (await notifications()).find(item => item.id === notificationId
      && item.closed === true));
    assert.ok(approval);
    assert.equal(approval.revision, 4);

    const cancelled = await waitFor(async () => (await notifications())
      .find(item => item.kind === 'approval' && item.id !== notificationId && item.closed === false));
    assert.ok(cancelled, JSON.stringify(await notifications()));
    assert.equal(cancelled.body, '在等你批准：删除临时文件');
    const proc = runtime.proc;
    runtime.stop();
    await waitForExit(proc, 10_000);
    const closed = await waitFor(async () => (await notifications()).find(item => item.id === cancelled.id
      && item.closed === true));
    assert.ok(closed, JSON.stringify(await notifications()));
    assert.equal(pushes.filter(args => args[0] === 'approval').length, 3);
    assert.equal(deliveries.length, 0);

    const responses = fs.readFileSync(capture, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      .filter(row => row.type === 'extension_ui_response');
    assert.deepEqual(responses.map(row => [row.id, row.confirmed, row.cancelled]), [
      ['approval-1', true, undefined],
      ['approval-2', false, undefined],
      ['approval-3', undefined, true],
    ]);
  } finally {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.lifetick.stop();
    ctx.manager.destroyAll();
    ctx.logbook.close();
    await ctx.store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test('a whole backend restart keeps report_done usable and recovers from a corrupt report file', async () => {
  const { build } = require('../src/server');
  const { normalizeAgent } = require('../src/config');
  const dir = tempDir('mousecrew-report-restart-');
  const tokenFile = path.join(dir, 'auth.json');
  const reportFile = path.join(dir, 'user-reports.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'desktop-token' }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'main-agent.json'), JSON.stringify({ workspace: 'front' }), { mode: 0o600 });
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'db.sqlite'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'), tokenFile,
    nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false },
    workspaces: [{ id: 'front', workDir: dir }, { id: 'back', workDir: dir }],
  };
  const raw = {
    id: 'worker', displayName: '前端', workspace: 'front', transport: 'terminal',
    terminal: { adapter: 'none' }, repos: [],
  };
  // Outside the main agent's workspace, so the report reaches the main agent and stays open.
  const other = { ...raw, id: 'other', displayName: '后端', workspace: 'back' };
  const pushes = [];
  const contexts = new Set();
  let server = null;
  const create = () => {
    const ctx = build(
      { config, agents: [normalizeAgent(raw, config.workspaces), normalizeAgent(other, config.workspaces)] },
      { phonePush: { notify: async (...args) => { pushes.push(args); return { targets: 1 }; } } },
    );
    contexts.add(ctx);
    return ctx;
  };
  const dispose = async ctx => {
    if (!contexts.delete(ctx)) return;
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.lifetick.stop();
    ctx.manager.destroyAll();
    ctx.logbook.close();
    await ctx.store.close();
  };
  try {
    const first = create();
    first.manager.emit('gave-up', { agent: 'other', kind: 'watchdog', waited: '60 秒' });
    for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
    const reportId = JSON.parse(fs.readFileSync(reportFile, 'utf8')).reports[0].id;
    await dispose(first);

    const second = create();
    server = http.createServer(second.app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const done = await call(
      base, 'POST', `/api/main-agent/reports/${reportId}/done`, { resolution: '已经处理' },
      second.scopedTokens.create('worker'), 'worker',
    );
    assert.equal(done.response.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.ok, true);
    assert.equal(done.body.report.state, 'handled');
    assert.equal(done.body.delivered.desktop, 1);
    assert.equal(done.body.delivered.phones, 1);
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    server = null;
    await dispose(second);

    fs.writeFileSync(reportFile, '{broken', 'utf8');
    const third = create();
    third.manager.emit('gave-up', { agent: 'other', kind: 'watchdog', waited: '61 秒' });
    for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
    const recovered = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
    assert.equal(recovered.reports.length, 1);
    assert.equal(recovered.reports[0].state, 'direct');
    await dispose(third);
  } finally {
    if (server) {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
    for (const ctx of [...contexts]) await dispose(ctx);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only non-empty direct replies and new approvals trigger phone push', async () => {
  const { build } = require('../src/server');
  const dir = tempDir('mousecrew-push-events-');
  const tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'server-token' }), { mode: 0o600 });
  const telegram = new EventEmitter();
  telegram.send = async () => true;
  telegram.destroy = () => {};
  const events = [];
  const phonePush = {
    notify: (kind, windowId, displayName, text, attachments) => events.push({
      kind, windowId, displayName,
      ...(text !== undefined ? { text } : {}),
      ...(attachments !== undefined ? { attachments } : {}),
    }),
  };
  const config = {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'db.sqlite'),
    archivePath: path.join(dir, 'archive.jsonl'), projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile, nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false }, workspaces: [],
  };
  const agents = [{ id: 'window-a', displayName: 'Window A', transport: 'remote', repos: [] }];
  const ctx = build({ config, agents }, { telegram, phonePush });
  try {
    ctx.manager.emit('done', { agent: 'window-a', text: 'reply', localSessionId: 's1' });
    ctx.manager.emit('done', { agent: 'window-a', text: '', localSessionId: 's1' });
    ctx.manager.emit('done', { agent: 'window-a', text: 'group reply', group: true, localSessionId: 's1' });
    ctx.manager.emit('approval', { agent: 'window-a', requestId: 'approval-1' });
    ctx.manager.emit('approval:resolved', { agent: 'window-a', requestId: 'approval-1' });
    assert.deepEqual(events, [
      {
        kind: 'reply', windowId: 'window-a', displayName: 'Window A',
        text: 'reply', attachments: [],
      },
      { kind: 'approval', windowId: 'window-a', displayName: 'Window A' },
    ]);
    const recorded = JSON.parse(fs.readFileSync(path.join(dir, 'user-reports.json'), 'utf8'));
    const approval = recorded.notifications.find(item => item.kind === 'approval');
    assert.equal(approval.closed, true);
    assert.equal(JSON.stringify(approval).includes('input'), false);
  } finally {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.lifetick.stop();
    ctx.manager.destroyAll();
    ctx.logbook.close();
    await ctx.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('待拍板推送：kind ask 带这件的 id、标题和问题开头照传，topic 按件分开', async () => {
  const dir = tempDir('mousecrew-push-ask-');
  const store = new PhoneKeyStore({ file: path.join(dir, 'phones.json') });
  const paired = pair(store, 'offline');
  store.savePushSubscription(paired.phone.id, paired.subscription);
  const calls = [];
  const push = new PhonePush({
    tokenFile: path.join(dir, 'auth.json'), phoneKeys: store,
    push: {
      generateVAPIDKeys: () => ({ publicKey: 'pub', privateKey: 'priv' }),
      sendNotification: async (...args) => { calls.push(args); return { statusCode: 201 }; },
    },
  });
  assert.deepEqual(await push.notify('ask', '7', '待拍板 · 线甲', '要不要开？', [], 'ask-7'), { targets: 1 });
  assert.deepEqual(JSON.parse(calls[0][1]), {
    kind: 'ask', askId: '7', title: '待拍板 · 线甲', body: '要不要开？',
  });
  assert.equal(calls[0][2].topic, 'ask-7');
  await push.notify('ask', '8', '待拍板 · 线乙', '另一件', [], 'ask-8');
  assert.deepEqual(JSON.parse(calls[1][1]), {
    kind: 'ask', askId: '8', title: '待拍板 · 线乙', body: '另一件',
  });
  assert.equal(calls[1][2].topic, 'ask-8', '两件各有各的 topic，不互相顶掉');
  fs.rmSync(dir, { recursive: true, force: true });
});
