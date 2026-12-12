const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const { build } = require('../src/server');

const TOKEN = 'phone-door-desktop-token';
const PHONE_ORIGIN = 'https://phone.example.test';

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Windows 上配对、撤销、读令牌都要问一遍「这个文件对别的普通用户私密吗」，问不出结果时
// 路由只回一个吞掉原因的 503 / 401。这里只把过程记下来（用了多久、跳出来的是哪个错码），
// 判定还是真那个 WindowsPrivateFiles 做的，真 PowerShell 也照起。
function recordingPrivateFiles() {
  const WindowsPrivateFiles = require('../kit/core/private-file/WindowsPrivateFiles');
  const runWindowsAcl = require('../kit/core/private-file/runWindowsAcl');
  const calls = [];
  const powershell = [];
  const real = new WindowsPrivateFiles({
    run(operation, files, environment) {
      const startedAt = Date.now();
      try {
        const facts = runWindowsAcl(operation, files, environment);
        powershell.push({ ms: Date.now() - startedAt, code: null });
        return facts;
      } catch (error) {
        powershell.push({ ms: Date.now() - startedAt, code: error.code || 'no-code' });
        throw error;
      }
    },
  });
  const names = args => args.flat().filter(arg => typeof arg === 'string').map(arg => path.basename(arg)).join(',');
  const privateFiles = new Proxy(real, {
    get(target, name) {
      const value = target[name];
      if (typeof value !== 'function') return value;
      return (...args) => {
        const startedAt = Date.now();
        const before = powershell.length;
        const record = code => calls.push({
          method: String(name),
          files: names(args),
          ms: Date.now() - startedAt,
          code,
          powershell: powershell.slice(before).map(entry => entry.code ? `${entry.ms} ms ${entry.code}` : `${entry.ms} ms`),
        });
        try {
          const result = value.apply(target, args);
          record(null);
          return result;
        } catch (error) {
          record(error && error.code ? String(error.code) : 'no-code');
          throw error;
        }
      };
    },
  });
  return { calls, privateFiles };
}

function describePrivateFileCalls(calls) {
  if (!calls || calls.length === 0) return 'private-file checks: none';
  return `private-file checks: ${calls.slice(-8).map(call => (
    `${call.method} ${call.files || '-'} ${call.ms} ms${call.code ? ` ${call.code}` : ''}`
    + (call.powershell.length ? ` (powershell ${call.powershell.join(' / ')})` : '')
  )).join('; ')}`;
}
// 503 不只出在查权限那一层：手机钥匙本自己的写盘、改名、store 判不可用都会抛，路由 catch 一盖
// 就只剩一个状态码。这里把真 phoneKeys 的方法原地换一层记录（仍是同一个对象，路由拿的就是它），
// 记跳出来的码和当时的 invalidReason。
function recordingPhoneKeys(phoneKeys) {
  const calls = [];
  const names = Object.getOwnPropertyNames(Object.getPrototypeOf(phoneKeys))
    .filter(name => name !== 'constructor' && typeof phoneKeys[name] === 'function');
  for (const name of names) {
    const original = phoneKeys[name];
    phoneKeys[name] = function (...args) {
      const startedAt = Date.now();
      const store = phoneKeys.invalidReason || null;
      try {
        const result = original.apply(phoneKeys, args);
        calls.push({ method: name, ms: Date.now() - startedAt, code: null, syscall: null, store });
        return result;
      } catch (error) {
        calls.push({
          method: name, ms: Date.now() - startedAt,
          code: error && error.code ? String(error.code) : 'no-code',
          syscall: error && error.syscall ? String(error.syscall) : null,
          store: phoneKeys.invalidReason || null,
        });
        throw error;
      }
    };
  }
  return { calls, restore: () => { for (const name of names) delete phoneKeys[name]; } };
}
// 401 有两个来源：查权限判不出来（上面记了），还有令牌文件本身读不动 / 内容不对 —— 后者
// 只在日志里说一句「cannot read token (…) -> refusing …」，外面只看到 401。
// 日志那句话是拼出来的，可能夹带文件里的东西：这里只认产品固定的几种说法，翻成一个标签，
// 原文一个字都不留在断言里。
const LOG_REASONS = [
  ['group/world accessible', 'token file is group/world accessible (want 0600)'],
  ['内容格式错误', 'token file content is not valid json'],
  ['is not valid JSON', 'token file content is not valid json'],
  ['Unexpected end of JSON input', 'token file content is not valid json'],
  ['has no "token" field', 'token file has no token field'],
  ['file is not private from other ordinary Windows users', 'key file is not private from other users'],
  ['file permissions cannot be determined', 'key file permissions cannot be determined'],
  ['file permissions must be 0600', 'key file permissions must be 0600'],
  ['invalid phone key record', 'invalid phone key record'],
  ['invalid phone key file shape', 'invalid phone key file shape'],
  ['file cannot be read', 'key file cannot be read'],
];
function classifyLog(text) {
  const match = LOG_REASONS.find(([needle]) => text.includes(needle));
  return match ? match[1] : 'unrecognised log line';
}
function recordingLogbook(logbook) {
  const lines = [];
  const original = logbook.append;
  logbook.append = function (entry, ...rest) {
    if (entry && (entry.level === 'error' || entry.level === 'warn') && entry.text) {
      lines.push({ level: entry.level, kind: entry.kind || null, reason: classifyLog(String(entry.text)) });
    }
    return original.call(logbook, entry, ...rest);
  };
  return { lines, restore: () => { logbook.append = original; } };
}
function describeRequest(response) {
  const parts = [];
  const keys = response.phoneKeyCalls || [];
  if (keys.length) {
    parts.push(`phoneKeys: ${keys.slice(-4).map(call => (
      `${call.method} ${call.ms} ms${call.code ? ` ${call.code}` : ''}`
      + (call.syscall ? ` on ${call.syscall}` : '')
      + (call.store ? ` (store: ${call.store})` : '')
    )).join('; ')}`);
  } else parts.push('phoneKeys: none');
  parts.push(describePrivateFileCalls(response.privateFileChecks));
  const logs = response.logLines || [];
  parts.push(logs.length
    ? `logs: ${logs.slice(-3).map(line => `${line.level} ${line.kind || '-'} "${line.reason}"`).join('; ')}`
    : 'logs: none');
  return parts.join(' · ');
}

async function fixture(t, { dir = null } = {}) {
  const root = dir || tempDir('phone-door-http-');
  const tokenFile = path.join(root, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const checks = recordingPrivateFiles();
  const ctx = build({ config: {
    host: '127.0.0.1', port: 0, dbPath: path.join(root, 'store.db'),
    archivePath: path.join(root, 'archive.jsonl'), projectsDir: path.join(root, 'projects'),
    projectDiscoveryFile: path.join(root, 'project-discovery.json'),
    tokenFile, notify: { type: 'none' }, delivery: {}, nudge: { enabled: false },
    contextWatch: { enabled: false }, workspaces: [],
  }, agents: [] }, { privateFiles: checks.privateFiles });
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const keyCalls = recordingPhoneKeys(ctx.phoneKeys);
  const logLines = recordingLogbook(ctx.logbook);
  t.after(async () => {
    keyCalls.restore();
    logLines.restore();
    ctx.login.destroy();
    ctx.projectDocuments.detach();
    ctx.meetings.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.threadWatcher.stop();
    ctx.lifetick.stop();
    ctx.watchdogFollowup.stop();
    ctx.manager.destroyAll();
    ctx.logbook.close();
    await ctx.store.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = async (options) => {
    const from = checks.calls.length;
    const keysFrom = keyCalls.calls.length;
    const logsFrom = logLines.lines.length;
    const body = options.text === undefined
      ? (options.body === undefined ? undefined : JSON.stringify(options.body))
      : options.text;
    const response = await fetch(base + options.route, {
      method: options.method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        ...(options.origin ? { Origin: options.origin } : {}),
        ...options.headers,
      },
      ...(body === undefined ? {} : { body }),
      redirect: 'manual',
    });
    response.privateFileChecks = checks.calls.slice(from);
    response.phoneKeyCalls = keyCalls.calls.slice(keysFrom);
    response.logLines = logLines.lines.slice(logsFrom);
    return response;
  };
  const request = (method, route, { body, token = TOKEN, origin, headers = {} } = {}) => send({
    method, route, body, token, origin, headers,
  });
  // 红的断言要能看出是哪一步、查权限那几下各用了多久、真正跳出来的是哪个错码；
  // 判法本身不动（还是 assert.equal 那个状态码）。
  const mark = () => ({ keys: keyCalls.calls.length, logs: logLines.lines.length, files: checks.calls.length });
  const since = from => ({
    phoneKeyCalls: keyCalls.calls.slice(from.keys),
    logLines: logLines.lines.slice(from.logs),
    privateFileChecks: checks.calls.slice(from.files),
  });
  const expectStatus = (response, expected, step) => {
    if (response.status === expected) return response;
    assert.equal(response.status, expected, `${step}: ${describeRequest(response)}`);
  };
  const issueCode = async (options) => {
    const response = await request('POST', '/api/phone/codes', options === undefined ? {} : { body: options });
    expectStatus(response, 200, 'ask the desktop for a pairing code');
    return response.json();
  };
  const pair = async (options) => {
    const { code } = await issueCode(options);
    const response = await request('POST', '/api/phone/pair', { token: null, body: { code } });
    expectStatus(response, 200, 'pair the phone with the code it was given');
    return response.json();
  };
  return { root, ctx, base, request, send, expectStatus, mark, since, issueCode, pair };
}

function streamHeaders(base, route, { token = null, origin = null } = {}) {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: url.hostname,
      port: url.port,
      path: route,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(origin ? { Origin: origin } : {}),
      },
    }, response => {
      resolve({
        status: response.statusCode,
        headers: response.headers,
        close: () => { response.destroy(); request.destroy(); },
      });
    });
    request.on('error', error => { if (!request.destroyed) reject(error); });
    request.end();
  });
}

test('a pairing code carries the phone app origin, its name, and the home phone id', async t => {
  const h = await fixture(t);

  for (const origin of ['http://phone.example.test', 'https://phone.example.test/path',
    'https://user:secret@phone.example.test', 'https://phone.example.test?q=1']) {
    const response = await h.request('POST', '/api/phone/codes', { body: { origin } });
    h.expectStatus(response, 400, `issue a code with origin ${origin}`);
    assert.equal((await response.json()).code, undefined, origin);
    const current = await h.request('GET', '/api/phone/codes/current');
    assert.equal((await current.json()).state, 'none', `${origin} must not issue a code`);
  }

  const paired = await h.pair({ origin: PHONE_ORIGIN, name: '我的手机', homePhoneId: 'home-phone-1' });
  assert.equal(paired.phone.name, '我的手机');
  const list = await (await h.request('GET', '/api/phone/phones')).json();
  assert.equal(list.phones.length, 1);
  assert.equal(list.phones[0].origin, PHONE_ORIGIN);
  assert.equal(list.phones[0].homePhoneId, 'home-phone-1');
  assert.equal(list.phones[0].name, '我的手机');

  const plain = await h.pair();
  const after = await (await h.request('GET', '/api/phone/phones')).json();
  const plainPhone = after.phones.find(phone => phone.id === plain.phone.id);
  assert.equal(plainPhone.origin, null);
  assert.equal(plainPhone.homePhoneId, null);
});

test('across addresses only registered phone app addresses get allow headers', async t => {
  const h = await fixture(t);
  const { token } = await h.pair({ origin: PHONE_ORIGIN });

  const preflight = await h.request('OPTIONS', '/api/orders', { token: null, origin: PHONE_ORIGIN });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), PHONE_ORIGIN);
  assert.match(preflight.headers.get('access-control-allow-methods'), /POST/);
  assert.match(preflight.headers.get('access-control-allow-headers'), /authorization/);
  assert.match(preflight.headers.get('vary'), /Origin/);

  const privateNetwork = await h.request('OPTIONS', '/api/orders', {
    token: null, origin: PHONE_ORIGIN, headers: { 'Access-Control-Request-Private-Network': 'true' },
  });
  assert.equal(privateNetwork.headers.get('access-control-allow-private-network'), 'true');
  const foreignPrivateNetwork = await h.request('OPTIONS', '/api/orders', {
    token: null, origin: 'https://other.example.test', headers: { 'Access-Control-Request-Private-Network': 'true' },
  });
  assert.equal(foreignPrivateNetwork.headers.get('access-control-allow-private-network'), null);

  const known = await h.request('OPTIONS', '/api/orders', { token: null, origin: 'https://other.example.test' });
  assert.notEqual(known.status, 204);
  assert.equal(known.headers.get('access-control-allow-origin'), null);

  const healthz = await h.request('GET', '/healthz', { token: null, origin: PHONE_ORIGIN });
  assert.equal(healthz.status, 200);
  assert.equal(healthz.headers.get('access-control-allow-origin'), PHONE_ORIGIN);

  const unauthorized = await h.request('GET', '/api/orders', { token: null, origin: PHONE_ORIGIN });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get('access-control-allow-origin'), PHONE_ORIGIN);

  const foreignUnauthorized = await h.request('GET', '/api/orders', { token: null, origin: 'https://other.example.test' });
  assert.equal(foreignUnauthorized.status, 401);
  assert.equal(foreignUnauthorized.headers.get('access-control-allow-origin'), null);

  const beforeStream = h.mark();
  const stream = await streamHeaders(h.base, '/api/v1/group/events', { token, origin: PHONE_ORIGIN });
  h.expectStatus({ status: stream.status, ...h.since(beforeStream) }, 200, 'open the phone event stream');
  assert.match(String(stream.headers['content-type']), /text\/event-stream/);
  assert.equal(stream.headers['access-control-allow-origin'], PHONE_ORIGIN);
  stream.close();

  const sameAddress = await h.request('GET', '/api/orders', { token: null });
  assert.equal(sameAddress.status, 401);
  assert.equal(sameAddress.headers.get('access-control-allow-origin'), null);
});

test('a body the json parser rejects still carries the allow header for a registered address', async t => {
  const h = await fixture(t);
  await h.pair({ origin: PHONE_ORIGIN });
  const raw = (body, origin) => h.send({
    method: 'POST', route: '/api/phone/pair', text: body, token: null, origin,
  });

  const broken = await raw('{"code":', PHONE_ORIGIN);
  h.expectStatus(broken, 400, 'pair with a body the json parser rejects');
  assert.equal(broken.headers.get('access-control-allow-origin'), PHONE_ORIGIN,
    'the phone has to be able to read the refusal');
  assert.match(String(broken.headers.get('vary')), /Origin/);

  const foreign = await raw('{"code":', 'https://other.example.test');
  h.expectStatus(foreign, 400, 'pair from an address nobody registered with a broken body');
  assert.equal(foreign.headers.get('access-control-allow-origin'), null);

  const { REQUEST_BYTES } = require('../src/lib/dm-attachments');
  const oversized = await raw(`{"pad":"${'x'.repeat(REQUEST_BYTES)}"}`, PHONE_ORIGIN);
  h.expectStatus(oversized, 400, 'pair with a body over the request limit');
  assert.equal(oversized.headers.get('access-control-allow-origin'), PHONE_ORIGIN,
    'the phone has to be able to read the refusal');
  assert.match(String((await oversized.json()).error), /MB/);
});

test('revoking a phone leaves its address readable so the phone can see its key is gone', async t => {
  const h = await fixture(t);
  const first = await h.pair({ origin: PHONE_ORIGIN });
  const second = await h.pair({ origin: PHONE_ORIGIN });

  const allowed = await h.request('OPTIONS', '/api/orders', { token: null, origin: PHONE_ORIGIN });
  assert.equal(allowed.status, 204);

  const firstRevoke = await h.request('DELETE', `/api/phone/phones/${first.phone.id}`);
  h.expectStatus(firstRevoke, 200, 'revoke the first phone');
  const stillAllowed = await h.request('OPTIONS', '/api/orders', { token: null, origin: PHONE_ORIGIN });
  assert.equal(stillAllowed.status, 204, 'the other phone still uses this address');

  const secondRevoke = await h.request('DELETE', `/api/phone/phones/${second.phone.id}`);
  h.expectStatus(secondRevoke, 200, 'revoke the second phone');
  const kept = await h.request('OPTIONS', '/api/orders', { token: null, origin: PHONE_ORIGIN });
  assert.equal(kept.status, 204, 'the last revoked phone reads its own answer');
  assert.equal(kept.headers.get('access-control-allow-origin'), PHONE_ORIGIN);

  const revoked = await h.request('GET', '/api/orders', { token: second.token, origin: PHONE_ORIGIN });
  assert.equal(revoked.status, 401);
  assert.equal(revoked.headers.get('access-control-allow-origin'), PHONE_ORIGIN,
    'the phone has to read the 401 instead of guessing the backend went away');

  const neverPaired = await h.request('OPTIONS', '/api/orders', { token: null, origin: 'https://other.example.test' });
  assert.notEqual(neverPaired.status, 204);
  assert.equal(neverPaired.headers.get('access-control-allow-origin'), null);
});

test('an expired code stops allowing its address immediately', async t => {
  const dir = tempDir('phone-door-clock-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = new Date('2026-11-14T00:00:00.000Z').getTime();
  const { createPhoneDoor } = require('../src/lib/phone-door');
  const door = createPhoneDoor({
    config: { tokenFile: path.join(dir, 'auth.json') },
    now: () => new Date(clock),
  });
  door.phoneKeys.createCode({ origin: PHONE_ORIGIN });
  const app = express();
  app.use(door.crossOrigin);
  app.get('/api/orders', (_req, res) => res.json({ ok: true }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const live = await fetch(`${base}/api/orders`, { headers: { Origin: PHONE_ORIGIN } });
  assert.equal(live.status, 200);
  assert.equal(live.headers.get('access-control-allow-origin'), PHONE_ORIGIN);

  clock += 10 * 60 * 1000 + 1;
  const expired = await fetch(`${base}/api/orders`, { headers: { Origin: PHONE_ORIGIN } });
  assert.equal(expired.status, 200);
  assert.equal(expired.headers.get('access-control-allow-origin'), null);
});

test('a code replaced by a newer one stops allowing its address', async t => {
  const h = await fixture(t);
  await h.issueCode({ origin: PHONE_ORIGIN });
  const allowed = await h.request('OPTIONS', '/api/orders', { token: null, origin: PHONE_ORIGIN });
  assert.equal(allowed.status, 204, 'the live code allows its address');

  await h.issueCode();
  const gone = await h.request('OPTIONS', '/api/orders', { token: null, origin: PHONE_ORIGIN });
  assert.notEqual(gone.status, 204, 'the replaced code does not allow anything any more');
  assert.equal(gone.headers.get('access-control-allow-origin'), null);
  const real = await h.request('GET', '/api/orders', { token: null, origin: PHONE_ORIGIN });
  assert.equal(real.status, 401);
  assert.equal(real.headers.get('access-control-allow-origin'), null);

  const { code } = await h.issueCode({ origin: PHONE_ORIGIN });
  assert.equal((await h.request('OPTIONS', '/api/orders', { token: null, origin: PHONE_ORIGIN })).status, 204,
    'a newer code carrying the same address still allows it');
  await h.request('POST', '/api/phone/pair', { token: null, body: { code } });
  await h.issueCode();
  assert.equal((await h.request('OPTIONS', '/api/orders', { token: null, origin: PHONE_ORIGIN })).status, 204,
    'the paired phone keeps this address after the code is replaced');
});

test('offers: the desktop hands a card, only the addressed phone reads and drops it', async t => {
  const h = await fixture(t);
  const target = await h.pair({ origin: PHONE_ORIGIN });
  const other = await h.pair();

  const card = {
    phoneId: target.phone.id, deviceName: 'work-server', url: 'https://server.example.test',
    code: 'one-time-code', expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    residenceDevice: 'server-1',
  };
  const handed = await h.request('POST', '/api/phone/offers', { body: card });
  h.expectStatus(handed, 201, 'hand the card to the desktop');
  const { id } = await handed.json();

  assert.equal((await h.request('POST', '/api/phone/offers', { body: card, token: target.token })).status, 403,
    'a phone key cannot hand itself a card');
  assert.equal((await h.request('POST', '/api/phone/offers', { body: { ...card, phoneId: 'phone-missing' } })).status, 404);
  assert.equal((await h.request('POST', '/api/phone/offers', { body: { ...card, url: 'http://server.example.test' } })).status, 400);
  assert.equal((await h.request('POST', '/api/phone/offers', {
    body: { ...card, expiresAt: new Date(Date.now() - 1000).toISOString() },
  })).status, 400);

  const mine = await (await h.request('GET', '/api/v1/phone/offers', { token: target.token })).json();
  assert.equal(mine.offers.length, 1);
  assert.deepEqual(mine.offers[0], {
    id, deviceName: 'work-server', url: 'https://server.example.test', code: 'one-time-code',
    expiresAt: card.expiresAt, residenceDevice: 'server-1',
  });
  const others = await (await h.request('GET', '/api/v1/phone/offers', { token: other.token })).json();
  assert.deepEqual(others.offers, []);

  assert.equal((await h.request('DELETE', `/api/v1/phone/offers/${id}`, { token: other.token })).status, 404);
  h.expectStatus(await h.request('DELETE', `/api/v1/phone/offers/${id}`, { token: target.token }), 204,
    'the addressed phone drops the card');
  const empty = await (await h.request('GET', '/api/v1/phone/offers', { token: target.token })).json();
  assert.deepEqual(empty.offers, []);

  const replaced = await h.request('POST', '/api/phone/offers', { body: { ...card, code: 'second-code' } });
  h.expectStatus(replaced, 201, 'hand the card again with a new code');
  const afterReplace = await (await h.request('GET', '/api/v1/phone/offers', { token: target.token })).json();
  assert.equal(afterReplace.offers.length, 1);
  assert.equal(afterReplace.offers[0].code, 'second-code');

  h.expectStatus(await h.request('DELETE', `/api/phone/phones/${target.phone.id}`), 200,
    'revoke the phone the cards belong to');
  assert.deepEqual(h.ctx.phoneOffers.listFor(target.phone.id), [],
    'revoking the phone drops its cards too');
});

test('an expired card is no longer handed to the phone', async t => {
  const h = await fixture(t);
  const target = await h.pair();
  const handed = await h.request('POST', '/api/phone/offers', { body: {
    phoneId: target.phone.id, deviceName: 'work-server', url: 'https://server.example.test',
    code: 'short-lived', expiresAt: new Date(Date.now() + 300).toISOString(),
  } });
  h.expectStatus(handed, 201, 'hand a short-lived card');
  const before = await (await h.request('GET', '/api/v1/phone/offers', { token: target.token })).json();
  assert.equal(before.offers.length, 1);

  await new Promise(resolve => setTimeout(resolve, 400));
  const after = await (await h.request('GET', '/api/v1/phone/offers', { token: target.token })).json();
  assert.deepEqual(after.offers, []);
});
test('the phone page only adds tailnet https addresses, any port, to connect-src and frame-src, plus tailnet wss to connect-src for calls', async t => {
  const { createMobileRouter } = require('../src/routes/mobile');
  const dir = tempDir('phone-door-csp-');
  fs.writeFileSync(path.join(dir, 'index.html'), 'mobile-marker');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = express();
  app.use(createMobileRouter({ mobileDir: dir }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/m/`);
  const csp = response.headers.get('content-security-policy');
  assert.match(csp, /connect-src 'self' https:\/\/\*\.ts\.net:\* wss:\/\/\*\.ts\.net:\*;/);
  assert.doesNotMatch(csp, /connect-src[^;]*https:(?!\/\/\*\.ts\.net:\*)/);
  assert.doesNotMatch(csp, /connect-src[^;]*wss:(?!\/\/\*\.ts\.net:\*)/);
  assert.match(csp, /frame-src 'self' https:\/\/\*\.ts\.net:\*;/);
  assert.doesNotMatch(csp, /frame-src[^;]*https:(?!\/\/\*\.ts\.net:\*)/);
});

function refusalOf(run) {
  try { run(); return null; } catch (error) { return error; }
}

test('a red 503 or 401 says which step, which code, and the reason it was swallowed', async t => {
  const brokenStore = await fixture(t);
  await brokenStore.pair({ origin: PHONE_ORIGIN });
  fs.writeFileSync(brokenStore.ctx.phoneKeys.file, 'not json');
  const storeResponse = await brokenStore.request('POST', '/api/phone/codes', { body: { origin: PHONE_ORIGIN } });
  const storeRefusal = refusalOf(() => brokenStore.expectStatus(storeResponse, 200, 'ask for a code'));
  assert.ok(storeRefusal, 'a broken key store must make this assertion fail');
  assert.match(storeRefusal.message, /ask for a code: .*phone_key_store_unavailable/);

  const brokenToken = await fixture(t);
  fs.writeFileSync(brokenToken.ctx.config.tokenFile, 'CANARY_TOKEN_FILE_BODY');
  const tokenResponse = await brokenToken.request('POST', '/api/phone/codes', { body: { origin: PHONE_ORIGIN } });
  const tokenRefusal = refusalOf(() => brokenToken.expectStatus(tokenResponse, 200, 'ask for a code'));
  assert.ok(tokenRefusal, 'an unreadable token file must make this assertion fail');
  assert.match(tokenRefusal.message, /ask for a code: .*token file content is not valid json/);
  assert.doesNotMatch(tokenRefusal.message, /CANARY_TOKEN_FILE_BODY/);
});

test('a rename the system refuses still shows up as a rename in the red message', async t => {
  const h = await fixture(t);
  const paired = await h.pair({ origin: PHONE_ORIGIN });
  const rename = fs.renameSync;
  fs.renameSync = () => {
    const error = new Error('EBUSY: resource busy or locked, rename');
    error.code = 'EBUSY';
    error.syscall = 'rename';
    throw error;
  };
  t.after(() => { fs.renameSync = rename; });
  const response = await h.request('DELETE', `/api/phone/phones/${paired.phone.id}`);
  const refusal = refusalOf(() => h.expectStatus(response, 200, 'revoke the phone'));
  assert.ok(refusal, 'a refused rename must make this assertion fail');
  assert.match(refusal.message, /revoke the phone: .*EBUSY on rename/);
  assert.match(refusal.message, /phone_key_store_unavailable|revoke/);
});
