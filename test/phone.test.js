const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const express = require('express');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PhoneKeyStore = require('../src/lib/phone-keys');
const assertPrivateFile = require('./assert-private-file');
const WindowsAclFixture = require('./fixtures/private-file/WindowsAclFixture.cjs');
const { createRequireToken } = require('../src/lib/require-token');
const { createApiV1 } = require('../src/lib/api-v1');
const { createLoginRouter } = require('../src/routes/login');
const { createPhoneRouter } = require('../src/routes/phone');
const { createMobileRouter } = require('../src/routes/mobile');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function pushSubscription() {
  const curve = crypto.createECDH('prime256v1');
  curve.generateKeys();
  return {
    subscription: {
      endpoint: 'https://push.example.test/subscription',
      keys: {
        p256dh: curve.getPublicKey(null, 'uncompressed').toString('base64url'),
        auth: crypto.randomBytes(16).toString('base64url'),
      },
    },
    contact: 'https://push.example.test/contact',
  };
}

async function start(app, t) {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.closeAllConnections?.();
    server.closeIdleConnections?.();
    server.close(resolve);
  }));
  return {
    server,
    base: `http://127.0.0.1:${server.address().port}`,
  };
}

async function call(base, method, route, body, token = null) {
  const response = await fetch(base + route, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* text or SSE */ }
  return { response, body: parsed, text };
}

async function untilClose(state, wanted) {
  const deadline = Date.now() + 2000;
  while (state.closed !== wanted && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(state.closed, wanted, wanted ? 'phone SSE was not closed' : 'another phone stream was closed');
}

function wireCall(base, method, route, token = null, body) {
  const url = new URL(base);
  const payload = body === undefined ? '' : JSON.stringify(body);
  const headers = [
    `${method} ${route} HTTP/1.1`,
    `Host: ${url.host}`,
    'Connection: close',
    ...(token ? [`Authorization: Bearer ${token}`] : []),
    ...(body === undefined ? [] : [
      'Content-Type: application/json',
      `Content-Length: ${Buffer.byteLength(payload)}`,
    ]),
    '',
    payload,
  ].join('\r\n');
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: url.hostname, port: Number(url.port) });
    let responseText = '';
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.on('connect', () => socket.end(headers));
    socket.on('data', chunk => {
      responseText += chunk.toString();
      const headerEnd = responseText.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const match = responseText.match(/^HTTP\/\d\.\d (\d{3})/);
      if (!match) return reject(new Error(`invalid HTTP response: ${responseText}`));
      finish({ status: Number(match[1]), text: responseText });
    });
    socket.on('end', () => {
      if (!settled) reject(new Error(`connection ended without headers: ${responseText}`));
    });
    socket.on('error', error => {
      if (!settled) reject(error);
    });
  });
}

test('phone-key 0640 invalidates phone pairing without overwriting the file', {
  skip: process.platform === 'win32' && 'phone-keys.reload uses ACLs on win32; 0640 is POSIX-only',
}, t => {
  const dir = tempDir('phone-key-0640-'), file = path.join(dir, 'phones.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new PhoneKeyStore({ file });
  const paired = store.pair(store.createCode().code, 'phone');
  const before = fs.readFileSync(file);
  fs.chmodSync(file, 0o640);
  assert.equal(store.authenticate(paired.token), null);
  assert.equal(store.invalidReason, 'file permissions must be 0600');
  assert.throws(() => store.createCode(), { code: 'phone_key_store_unavailable' });
  assert.equal(Buffer.compare(fs.readFileSync(file), before), 0);
});

test('phone-key EIO leaves the original file unchanged and removes the temporary file', t => {
  const dir = tempDir('phone-key-eio-'), file = path.join(dir, 'phones.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new PhoneKeyStore({ file });
  const paired = store.pair(store.createCode().code, 'original');
  const before = fs.readFileSync(file);
  t.mock.method(fs, 'fsyncSync', () => { throw Object.assign(new Error('forced file flush failure'), { code: 'EIO' }); });
  assert.throws(() => store.revoke(paired.phone.id), { code: 'EIO' });
  assert.equal(Buffer.compare(fs.readFileSync(file), before), 0);
  assert.deepEqual(fs.readdirSync(dir), ['phones.json']);
  assert.equal(new PhoneKeyStore({ file }).authenticate(paired.token).id, paired.phone.id);
});

test('phone-key Users:R invalidates phone pairing', {
  skip: process.platform !== 'win32' && 'phone-keys.reload calls the shared ACL reader only on win32',
}, t => {
  const dir = tempDir('phone-key-users-'), file = path.join(dir, 'phones.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new PhoneKeyStore({ file });
  const paired = store.pair(store.createCode().code, 'phone');
  new WindowsAclFixture().grantRead(file, 'S-1-5-32-545');
  assert.equal(store.authenticate(paired.token), null);
  assert.match(store.invalidReason, /other ordinary Windows users/);
  assert.throws(() => store.createCode(), { code: 'phone_key_store_unavailable' });
});

test('phone-key Windows write flushes successfully and reloads the paired phone', {
  skip: process.platform !== 'win32' && 'phone-keys.write uses Windows directory and file ACL checks only on win32',
}, t => {
  const root = tempDir('phone-key-windows-write-'), directory = path.join(root, 'keys'), file = path.join(directory, 'phones.json');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const acl = new WindowsAclFixture();
  acl.grantRead(root, 'S-1-5-32-545');
  const store = new PhoneKeyStore({ file });
  const paired = store.pair(store.createCode().code, 'phone');
  assert.equal(new PhoneKeyStore({ file }).authenticate(paired.token).id, paired.phone.id);
  assert.equal(acl.read(directory).protected, true);
  assertPrivateFile(file);
});

test('phone pairing codes are one-use, concurrent-safe, and persist only token hashes', () => {
  const dir = tempDir('mousecrew-phone-store-');
  const file = path.join(dir, 'phones.json');
  let clock = new Date('2026-10-18T00:00:00.000Z');
  const store = new PhoneKeyStore({ file, now: () => clock });
  const { code } = store.createCode();
  const fsync = fs.fsyncSync;
  let fsyncCount = 0;
  fs.fsyncSync = (...args) => {
    fsyncCount += 1;
    return fsync(...args);
  };
  let paired;
  try {
    paired = store.pair(code, '我的手机');
  } finally {
    fs.fsyncSync = fsync;
  }
  assert.equal(store.authenticate(paired.token).id, paired.phone.id);
  assert.equal(new PhoneKeyStore({ file, now: () => clock }).authenticate(paired.token).id, paired.phone.id);
  if (process.platform === 'win32') assert.equal(fsyncCount, 1, 'a Windows replacement syncs only the file');
  else assert.equal(fsyncCount, 2, 'a replacement syncs the file and its parent directory');
  assertPrivateFile(file, () => {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });
  assert.equal(fs.readFileSync(file, 'utf8').includes(paired.token), false);
  assert.throws(() => store.pair(code, '第二台'), error => error.code === 'invalid_pairing_code');

  const concurrentCode = store.createCode().code;
  const results = [0, 1].map(() => {
    try { return { value: store.pair(concurrentCode, '并发手机') }; }
    catch (error) { return { error }; }
  });
  assert.equal(results.filter(result => result.value).length, 1);
  assert.equal(results.filter(result => result.error?.code === 'invalid_pairing_code').length, 1);

  const expired = store.createCode().code;
  clock = new Date(clock.getTime() + 10 * 60 * 1000 + 1);
  assert.throws(() => store.pair(expired, '过期手机'), error => error.code === 'invalid_pairing_code');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('desktop pairing status expires, records the used phone, and clears old codes', () => {
  const dir = tempDir('mousecrew-phone-current-');
  const file = path.join(dir, 'phones.json');
  let clock = new Date('2026-10-18T00:00:00.000Z');
  const store = new PhoneKeyStore({ file, now: () => clock });
  assert.deepEqual(store.currentCode(), { state: 'none', expiresAt: null, phone: null });

  const first = store.createCode();
  assert.deepEqual(store.currentCode(), { state: 'live', expiresAt: first.expiresAt, phone: null });
  const second = store.createCode();
  assert.throws(() => store.pair(first.code, '旧码手机'), error => error.code === 'invalid_pairing_code');
  const paired = store.pair(second.code, '现场手机');
  assert.deepEqual(store.currentCode(), {
    state: 'used', expiresAt: second.expiresAt, phone: paired.phone,
  });

  const third = store.createCode();
  clock = new Date(clock.getTime() + 10 * 60 * 1000 + 1);
  assert.deepEqual(store.currentCode(), { state: 'expired', expiresAt: third.expiresAt, phone: null });
  assert.throws(() => store.pair(third.code, '过期手机'), error => error.code === 'invalid_pairing_code');
  const restarted = new PhoneKeyStore({ file, now: () => clock });
  assert.deepEqual(restarted.currentCode(), { state: 'none', expiresAt: null, phone: null });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('desktop phone list marks a phone disconnected after its stream closes', () => {
  const dir = tempDir('mousecrew-phone-connection-');
  const store = new PhoneKeyStore({ file: path.join(dir, 'phones.json') });
  const paired = store.pair(store.createCode().code, '断流手机');
  const response = new EventEmitter();
  store.trackConnection(paired.phone.id, response);

  assert.equal(store.listForDesktop()[0].connected, true);
  response.emit('close');
  assert.equal(store.listForDesktop()[0].connected, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('bad phone-key files fail closed without being overwritten', () => {
  const dir = tempDir('mousecrew-phone-bad-file-');
  const file = path.join(dir, 'phones.json');
  const original = '{"phones":[}';
  fs.writeFileSync(file, original, { mode: 0o600 });
  const entries = [];
  const store = new PhoneKeyStore({ file, logbook: { append(entry) { entries.push(entry); } } });
  assert.equal(store.authenticate('anything'), null);
  assert.equal(store.list().length, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.ok(entries.some(entry => entry.kind === 'phone-auth' && /disabled/.test(entry.text)));

  fs.writeFileSync(file, JSON.stringify({ phones: [] }), { mode: 0o600 });
  if (process.platform === 'win32') new WindowsAclFixture().grantRead(file, 'S-1-5-32-545');
  else fs.chmodSync(file, 0o644);
  const permissionStore = new PhoneKeyStore({ file, logbook: { append() {} } });
  assert.equal(permissionStore.authenticate('anything'), null);
  assert.throws(() => permissionStore.revoke('phone-id'), error => error.code === 'phone_key_store_unavailable');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('phone tokens use the normal API gate, obey the deny matrix, and revoke live streams', async t => {
  const dir = tempDir('mousecrew-phone-http-');
  const authFile = path.join(dir, 'auth.json');
  const mobileDir = path.join(dir, 'mobile');
  fs.writeFileSync(authFile, JSON.stringify({ token: 'desktop-token' }), { mode: 0o600 });
  fs.mkdirSync(mobileDir);
  fs.writeFileSync(path.join(mobileDir, 'index.html'), 'phone-page');
  const authLogs = [];
  const phoneKeys = new PhoneKeyStore({
    file: path.join(dir, 'phones.json'),
    logbook: { append(entry) { authLogs.push(entry); } },
  });
  const gate = createRequireToken({
    loadToken: () => 'desktop-token', phoneKeys,
    logbook: { append(entry) { authLogs.push(entry); } },
  });
  const requireToken = (req, res, next) => gate(req, res, req.path) && next();
  const app = express();
  app.use(express.json());
  app.use(createApiV1());
  app.use(createMobileRouter({ mobileDir }));
  app.use(createPhoneRouter({ phoneKeys, requireToken }));
  app.get('/api/orders', requireToken, (req, res) => res.json({ phoneId: req.phoneId || null }));
  app.get('/api/login/providers', requireToken, (_req, res) => res.json({ ok: true }));
  app.post('/api/agent/window/shell', requireToken, (_req, res) => res.json({ ok: true }));
  app.get('/mcp/anything', requireToken, (_req, res) => res.json({ ok: true }));
  app.get('/api/agents/events', requireToken, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"connected"}\n\n');
  });
  const { base } = await start(app, t);

  const codeResponse = await call(base, 'POST', '/api/phone/codes', undefined, 'desktop-token');
  const code = codeResponse.body.code;
  assert.deepEqual((await call(base, 'GET', '/api/phone/codes/current', undefined, 'desktop-token')).body, {
    state: 'live', expiresAt: codeResponse.body.expiresAt, phone: null,
  });
  const paired = (await call(base, 'POST', '/api/phone/pair', { code, name: '手机' })).body;
  const phoneToken = paired.token;
  assert.deepEqual(Object.keys(paired).sort(), ['phone', 'token']);
  assert.deepEqual(Object.keys(paired.phone).sort(), ['createdAt', 'homePhoneId', 'id', 'name', 'origin']);
  assert.deepEqual((await call(base, 'GET', '/api/phone/codes/current', undefined, 'desktop-token')).body, {
    state: 'used', expiresAt: codeResponse.body.expiresAt, phone: paired.phone,
  });
  assert.ok(authLogs.some(entry => entry.text === `paired phone=${paired.phone.id} name=${paired.phone.name}`));
  const logCountBeforeNormalRequest = authLogs.length;
  assert.equal((await call(base, 'GET', '/api/v1/orders', undefined, phoneToken)).response.status, 200);
  assert.equal(authLogs.length, logCountBeforeNormalRequest, 'normal phone requests do not create numbered logs');
  let phones = (await call(base, 'GET', '/api/phone/phones', undefined, 'desktop-token')).body.phones;
  assert.deepEqual(phones.map(({ id, name, connected, pushEnabled }) => ({ id, name, connected, pushEnabled })), [{
    id: paired.phone.id, name: paired.phone.name, connected: false, pushEnabled: false,
  }]);
  const subscription = pushSubscription();
  assert.equal((await call(base, 'PUT', '/api/v1/phone/push', subscription, phoneToken)).response.status, 204);
  phones = (await call(base, 'GET', '/api/phone/phones', undefined, 'desktop-token')).body.phones;
  assert.equal(phones[0].pushEnabled, true);
  assert.equal((await call(base, 'DELETE', '/api/v1/phone/push', undefined, phoneToken)).response.status, 204);
  phones = (await call(base, 'GET', '/api/phone/phones', undefined, 'desktop-token')).body.phones;
  assert.equal(phones[0].pushEnabled, false);
  assert.equal((await call(base, 'GET', '/api/Login/providers', undefined, phoneToken)).response.status, 403);
  assert.equal((await call(base, 'GET', '/api/login/providers/', undefined, phoneToken)).response.status, 403);
  assert.equal((await call(base, 'GET', '/API/LOGIN/providers', undefined, phoneToken)).response.status, 403);
  assert.equal((await call(base, 'POST', '/api/agent/window/SHELL/', { command: 'echo no' }, phoneToken)).response.status, 403);
  assert.equal((await call(base, 'POST', '/API/AGENT/window/shell/', { command: 'echo no' }, phoneToken)).response.status, 403);
  assert.equal((await call(base, 'GET', '/MCP/anything/', undefined, phoneToken)).response.status, 403);
  assert.equal((await call(base, 'POST', '/API/PHONE/CODES/', undefined, phoneToken)).response.status, 403);
  assert.equal((await call(base, 'GET', '/api/phone/phones/', undefined, phoneToken)).response.status, 403);
  assert.equal((await call(base, 'GET', '/API/PHONE/PHONES', undefined, phoneToken)).response.status, 403);

  const streamClosed = new Promise((resolve, reject) => {
    const request = http.get(`${base}/api/v1/agents/events`, { headers: { Authorization: `Bearer ${phoneToken}` } }, response => {
      response.once('data', async () => {
        try {
          phones = (await call(base, 'GET', '/api/phone/phones', undefined, 'desktop-token')).body.phones;
          assert.equal(phones[0].connected, true);
          const revoke = await call(base, 'DELETE', `/api/phone/phones/${phones[0].id}`, undefined, 'desktop-token');
          assert.equal(revoke.response.status, 200);
          assert.ok(authLogs.some(entry => entry.text === `revoked phone=${paired.phone.id} name=${paired.phone.name}`));
        } catch (error) {
          reject(error);
        }
      });
      response.once('close', resolve);
    });
    request.once('error', reject);
  });
  await Promise.race([
    streamClosed,
    new Promise((_, reject) => setTimeout(() => reject(new Error('phone SSE was not closed')), 2_000)),
  ]);
  assert.deepEqual((await call(base, 'GET', '/api/phone/phones', undefined, 'desktop-token')).body.phones, []);
  assert.equal((await call(base, 'GET', '/api/orders', undefined, phoneToken)).response.status, 401);
  assert.ok(authLogs.some(entry => entry.level === 'warn'
    && entry.text.includes(`phone=${paired.phone.id} name=${paired.phone.name}`)));
  assert.ok(authLogs.every(entry => !entry.text.includes(phoneToken)), 'phone request logs never contain the key');
  fs.rmSync(dir, { recursive: true, force: true });
});

// A revoke whose permission check or directory flush fails has already renamed the new file into
// place: the answer is 503, but the phone is off the disk, so its stream must be gone by then and
// the second revoke answers 404 without leaving anything connected.
test('a phone revoke that fails after the rename answers 503 with its stream already closed', async t => {
  const dir = tempDir('mousecrew-phone-http-half-');
  const authFile = path.join(dir, 'auth.json');
  fs.writeFileSync(authFile, JSON.stringify({ token: 'desktop-token' }), { mode: 0o600 });
  const phoneKeys = new PhoneKeyStore({ file: path.join(dir, 'phones.json') });
  const gate = createRequireToken({ loadToken: () => 'desktop-token', phoneKeys });
  const requireToken = (req, res, next) => gate(req, res, req.path) && next();
  const app = express();
  app.use(express.json());
  app.use(createApiV1());
  app.use(createPhoneRouter({ phoneKeys, requireToken }));
  app.get('/api/agents/events', requireToken, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"connected"}\n\n');
  });
  const { base } = await start(app, t);

  const pairPhone = async name => {
    const code = (await call(base, 'POST', '/api/phone/codes', undefined, 'desktop-token')).body.code;
    return (await call(base, 'POST', '/api/phone/pair', { code, name })).body;
  };
  const a = await pairPhone('A');
  const b = await pairPhone('B');
  const openStream = token => {
    const state = { closed: false };
    state.ready = new Promise(resolve => {
      const request = http.get(`${base}/api/v1/agents/events`, { headers: { Authorization: `Bearer ${token}` } }, response => {
        response.once('data', resolve);
        response.once('close', () => { state.closed = true; });
      });
      request.once('error', () => { state.closed = true; });
      t.after(() => request.destroy());
    });
    return state;
  };
  const aStream = openStream(a.token), bStream = openStream(b.token);
  await Promise.all([aStream.ready, bStream.ready]);

  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    throw Object.assign(new Error('forced failure after the rename'), { code: 'EIO' });
  });
  const failed = await call(base, 'DELETE', `/api/phone/phones/${a.phone.id}`, undefined, 'desktop-token');
  assert.equal(failed.response.status, 503);
  assert.equal(phoneKeys.authenticate(a.token), null);
  t.mock.restoreAll();

  await untilClose(aStream, true);
  await untilClose(bStream, false);

  assert.equal((await call(base, 'DELETE', `/api/phone/phones/${a.phone.id}`, undefined, 'desktop-token')).response.status, 404);
  await untilClose(aStream, true);
  await untilClose(bStream, false);
  assert.deepEqual(phoneKeys.list().map(phone => phone.id), [b.phone.id]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('phone tokens can read only the login model list', async t => {
  const dir = tempDir('mousecrew-phone-models-');
  const authLogs = [];
  const handlerHits = {
    models: 0,
    providers: 0,
    addProvider: 0,
    updateProvider: 0,
    deleteProvider: 0,
    probeModels: 0,
    startLogin: 0,
    loginEvents: 0,
    loginState: 0,
    respondPrompt: 0,
    cancelPrompt: 0,
    cancelLogin: 0,
    agentShell: 0,
    phoneCodes: 0,
    phoneList: 0,
    phoneDelete: 0,
    mcp: 0,
    folderScan: 0,
  };
  const phoneKeys = new PhoneKeyStore({
    file: path.join(dir, 'phones.json'),
    logbook: { append(entry) { authLogs.push(entry); } },
  });
  const gate = createRequireToken({
    loadToken: () => 'desktop-token', phoneKeys,
    logbook: { append(entry) { authLogs.push(entry); } },
  });
  const requireToken = (req, res, next) => gate(req, res, req.path) && next();
  const model = { id: 'example-model', name: 'Example', provider: 'example', reasoning: true, contextWindow: 42 };
  const login = {
    async listModels(provider) {
      handlerHits.models += 1;
      if (provider === 'missing') throw Object.assign(new Error('missing'), { code: 'pi_not_found' });
      if (provider === 'unknown') throw new Error('unknown provider');
      return [model];
    },
    async listProviders() {
      handlerHits.providers += 1;
      return [];
    },
    async startLogin() {
      handlerHits.startLogin += 1;
      return 'fixture-login';
    },
    async addProvider() { handlerHits.addProvider += 1; return {}; },
    async updateProvider() { handlerHits.updateProvider += 1; return {}; },
    async deleteProvider() { handlerHits.deleteProvider += 1; return {}; },
    async probeModels() { handlerHits.probeModels += 1; return []; },
    onEvent() {
      handlerHits.loginEvents += 1;
      return () => {};
    },
    state() {
      handlerHits.loginState += 1;
      return { state: 'idle' };
    },
    respondPrompt() {
      handlerHits.respondPrompt += 1;
      return true;
    },
    cancelPrompt() {
      handlerHits.cancelPrompt += 1;
      return true;
    },
    cancelLogin() {
      handlerHits.cancelLogin += 1;
      return true;
    },
  };
  const app = express();
  app.use(express.json());
  app.use(createApiV1());
  app.use(createLoginRouter({ login, requireToken }));
  app.post('/api/phone/codes', requireToken, (_req, res) => {
    handlerHits.phoneCodes += 1;
    res.json({ ok: true });
  });
  app.get('/api/phone/phones', requireToken, (_req, res) => {
    handlerHits.phoneList += 1;
    res.json({ phones: [] });
  });
  app.get('/mcp/anything', requireToken, (_req, res) => {
    handlerHits.mcp += 1;
    res.json({ ok: true });
  });
  app.post('/api/agent/:agent/shell', requireToken, (_req, res) => {
    handlerHits.agentShell += 1;
    res.json({ ok: true });
  });
  app.delete('/api/phone/phones/:id', requireToken, (_req, res) => {
    handlerHits.phoneDelete += 1;
    res.json({ ok: true });
  });
  app.get('/api/projects/folder-scan', requireToken, (_req, res) => {
    handlerHits.folderScan += 1;
    res.json({ ok: true });
  });
  const { base } = await start(app, t);
  const phoneToken = phoneKeys.pair(phoneKeys.createCode().code, '模型手机').token;
  const logCountBeforeModels = authLogs.length;

  for (const route of [
    '/api/login/models?provider=example',
    '/api/login/models/?provider=example',
    '/API/LOGIN/MODELS?provider=example',
  ]) {
    const beforeModels = handlerHits.models;
    const desktop = await call(base, 'GET', route, undefined, 'desktop-token');
    const phone = await call(base, 'GET', route.replace(/^\/api/i, '/api/v1'), undefined, phoneToken);
    assert.equal(desktop.response.status, 200, route);
    assert.equal(phone.response.status, 200, route);
    assert.deepEqual(phone.body, desktop.body, route);
    assert.equal(handlerHits.models, beforeModels + 2, `${route} enters models twice`);
  }
  for (const provider of ['unknown', 'missing']) {
    const route = `/api/login/models?provider=${provider}`;
    const desktop = await call(base, 'GET', route, undefined, 'desktop-token');
    const phone = await call(base, 'GET', route.replace(/^\/api/i, '/api/v1'), undefined, phoneToken);
    assert.equal(phone.response.status, desktop.response.status, provider);
    assert.deepEqual(phone.body, desktop.body, provider);
  }
  assert.equal(authLogs.length, logCountBeforeModels, 'reading models does not add a phone auth log');

  const rawTargets = route => [route, `http://x${route}`, `${route}#`, `${route}#x`];
  const forbiddenHandlerCases = [
    ['POST', '/api/phone/codes', 'phoneCodes', {}],
    ['GET', '/api/phone/phones', 'phoneList'],
    ['GET', '/api/login/providers', 'providers'],
    ['POST', '/api/login/providers', 'addProvider', {}],
    ['PUT', '/api/login/providers/example', 'updateProvider', {}],
    ['DELETE', '/api/login/providers/example', 'deleteProvider'],
    ['POST', '/api/login/models/probe', 'probeModels', {}],
    ['POST', '/api/login', 'startLogin', {}],
    ['GET', '/api/login/events', 'loginEvents'],
    ['GET', '/api/login/state', 'loginState'],
    ['POST', '/api/login/prompts/nope', 'respondPrompt', { value: 'x' }],
    ['DELETE', '/api/login/prompts/nope', 'cancelPrompt'],
    ['DELETE', '/api/login/fixture-login', 'cancelLogin'],
    ['GET', '/mcp/anything', 'mcp'],
    ['POST', '/api/agent/a1/shell', 'agentShell', { command: 'echo no' }],
    ['DELETE', '/api/phone/phones/phone-1', 'phoneDelete'],
    ['GET', '/api/projects/folder-scan?root=/tmp', 'folderScan'],
    ['HEAD', '/api/projects/folder-scan?root=/tmp', 'folderScan'],
  ];
  for (const [method, route, handler, body] of forbiddenHandlerCases) {
    for (const target of rawTargets(route)) {
      const beforeHandler = handlerHits[handler];
      assert.equal((await wireCall(base, method, target, phoneToken, body)).status, 403,
        `${method} ${target}`);
      assert.equal(handlerHits[handler], beforeHandler, `${target} handler stays blocked`);
    }
  }

  const beforeUnmatchedForbidden = { ...handlerHits };
  for (const [method, route, body] of [
    ['GET', '/api/login'],
    ['GET', '/api/login/'],
    ['DELETE', '/api/login/models'],
    ['POST', '/api/login/models', {}],
    ['GET', '/api/login/models/x'],
  ]) {
    for (const target of rawTargets(route)) {
      assert.equal((await wireCall(base, method, target, phoneToken, body)).status, 403,
        `${method} ${target}`);
    }
  }
  assert.deepEqual(handlerHits, beforeUnmatchedForbidden, 'blocked unmatched paths do not enter handlers');

  for (const [method, route, body, handler] of [
    ['DELETE', '/api/login/..', undefined, 'cancelLogin'],
    ['DELETE', '/api/login/%2e%2e', undefined, 'cancelLogin'],
    ['GET', '/api/login/models//', undefined, 'models'],
    ['GET', '/api/login/providers/../models', undefined, 'models'],
    ['POST', '/api/agent/../shell', { command: 'echo no' }, 'agentShell'],
    ['DELETE', '/api/phone/phones/..', undefined, 'phoneDelete'],
  ]) {
    const beforeHandler = handlerHits[handler];
    assert.equal((await wireCall(base, method, route, phoneToken, body)).status, 403,
      `${method} ${route}`);
    assert.equal(handlerHits[handler], beforeHandler, `${route} handler stays blocked`);
  }

  for (const route of [
    '/api/login/models',
    '/api/login/models/',
    '/API/LOGIN/MODELS',
  ]) {
    const beforeModels = handlerHits.models;
    assert.equal((await wireCall(base, 'GET', route.replace(/^\/api/i, '/api/v1'), phoneToken)).status, 200, route);
    assert.equal(handlerHits.models, beforeModels + 1, `${route} enters models handler once`);
  }

  for (const route of [
    'http://x/api/login/models',
    '/api/login/models#',
    '/api/login/models#x',
    '/api/login/models//',
    '/api/login/providers/../models',
    '/api/login/../models',
  ]) {
    const beforeModels = handlerHits.models;
    assert.equal((await wireCall(base, 'GET', route, phoneToken)).status, 403, route);
    assert.equal(handlerHits.models, beforeModels, `${route} does not enter models handler`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('mobile output is bounded to its real directory and sets its security headers', async t => {
  const dir = tempDir('mousecrew-mobile-http-');
  const mobileDir = path.join(dir, 'mobile');
  fs.mkdirSync(path.join(mobileDir, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(mobileDir, 'index.html'), 'mobile-marker');
  fs.writeFileSync(path.join(mobileDir, 'nested', 'site.webmanifest'), '{}');
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'outside-marker');
  fs.symlinkSync(path.join(dir, 'outside.txt'), path.join(mobileDir, 'outward.txt'));
  const mobileApp = express();
  mobileApp.use(createMobileRouter({ mobileDir }));
  const { base } = await start(mobileApp, t);
  const page = await call(base, 'GET', '/m/');
  assert.equal(page.response.status, 200);
  assert.equal(page.text, 'mobile-marker');
  assert.equal(page.response.headers.get('cache-control'), 'no-store');
  assert.equal(page.response.headers.get('x-content-type-options'), 'nosniff');
  const csp = page.response.headers.get('content-security-policy');
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /frame-src 'self'/);
  const manifest = await call(base, 'GET', '/m/nested/site.webmanifest');
  assert.equal(manifest.response.headers.get('content-type'), 'application/manifest+json');
  for (const route of ['/m/../outside.txt', '/m/%2e%2e/outside.txt', '/m/outward.txt']) {
    const response = await new Promise(resolve => {
      const request = http.request(new URL(route, base), result => {
        let body = '';
        result.on('data', chunk => { body += chunk; });
        result.on('end', () => resolve({ result, body }));
      });
      request.end();
    });
    assert.equal(response.result.statusCode, 404, route);
    assert.doesNotMatch(response.body, /outside-marker/);
  }
  const redirect = await call(base, 'GET', '/m');
  assert.equal(redirect.response.status, 302);
  assert.equal(redirect.response.headers.get('location'), '/m/');
  fs.rmSync(dir, { recursive: true, force: true });
});
