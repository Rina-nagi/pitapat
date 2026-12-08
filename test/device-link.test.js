const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const DeviceLink = require('../src/lib/device-link');
const DevicePairing = require('../src/lib/device-pairing');
const DeviceKeyStore = require('../src/lib/device-keys');
const codec = require('../src/lib/device-link-code');
const { build } = require('../src/server');
const LinkForward = require('../desktop/main/LinkForward');
const DeviceService = require('../desktop/main/DeviceService');
const DeviceOffers = require('../src/lib/device-offers');
const DeviceRegistry = require('../desktop/main/DeviceRegistry');
const DeviceLinkService = require('../desktop/main/DeviceLinkService');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');

const TOKEN = 'device-link-test-server-token';
const KEY = 'a'.repeat(43);
const VIEW = 'b'.repeat(43);

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-link-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function owner(t, options = {}) {
  const dir = temporary(t);
  const keys = { list: () => [] };
  const pairing = new DevicePairing({ deviceKeys: keys });
  const calls = [];
  const result = { device: { id: 'device-id', key: KEY, name: 'member' }, viewKey: VIEW };
  const request = options.fetch || (async (url, init) => {
    calls.push([url, init]);
    return url.endsWith('/api/group-names')
      ? { ok: true, json: async () => ({ app: 'Group' }) }
      : { ok: true, status: 200, json: async () => result };
  });
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined;
  const link = new DeviceLink({ directory: dir, deviceKeys: keys, pairing, privateFiles, fetch: request });
  const makeCode = () => codec.encode('http://127.0.0.1:4321', 'c'.repeat(24), '主设备');
  return { dir, keys, pairing, calls, link, makeCode, result };
}

async function fixture(t, { captureOffers = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-link-'));
  const tokenFile = path.join(dir, 'auth.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : null;
  const ctx = build({ config: {
    host: '127.0.0.1', port: 0, dbPath: path.join(dir, 'store.db'), archivePath: path.join(dir, 'archive.jsonl'),
    projectsDir: path.join(dir, 'projects'), projectDiscoveryFile: path.join(dir, 'project-discovery.json'), tokenFile,
    notify: { type: 'none' }, delivery: {}, nudge: { enabled: false }, contextWatch: { enabled: false },
    crewMcp: true, workspaces: [],
  }, agents: [] }, privateFiles ? { privateFiles } : {});
  const offerResponses = [];
  const server = http.createServer((req, res) => {
    if (captureOffers && req.url.startsWith('/api/device-offers') && req.method !== 'GET') {
      const chunks = [];
      const write = res.write, end = res.end;
      const collect = chunk => { if (chunk != null) chunks.push(Buffer.from(chunk)); };
      res.write = function (chunk, ...args) { collect(chunk); return write.call(this, chunk, ...args); };
      res.end = function (chunk, ...args) {
        collect(chunk);
        offerResponses.push({ method: req.method, status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
        return end.call(this, chunk, ...args);
      };
    }
    ctx.app(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    ctx.homeBridge?.destroy(); ctx.login.destroy(); ctx.projectDocuments.detach(); ctx.meetings.detach();
    ctx.hub.detach(); ctx.dispatcher.detach(); ctx.threadWatcher.stop(); ctx.lifetick.stop();
    ctx.watchdogFollowup.stop(); ctx.manager.destroyAll(); ctx.logbook.close(); await ctx.store.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body, token = TOKEN) => {
    const res = await fetch(base + route, { method, headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, value: JSON.parse(text), text };
  };
  return { dir, ctx, base, call, server, offerResponses };
}

test('member offers use the authenticated device and its reverse key ends on leave', async t => {
  const home = await fixture(t, { captureOffers: true });
  const member = await fixture(t);
  const responses = [];
  for (const side of [home, member]) {
    const call = side.call;
    side.call = async (method, route, ...args) => {
      const result = await call(method, route, ...args);
      if (!(method === 'GET' && route === '/api/device-offers')) responses.push(result.text);
      return result;
    };
  }
  const code = await home.call('POST', '/api/device-pair/codes', { address: home.base });
  const joined = await member.call('POST', '/api/device-link/join', { linkCode: code.value.linkCode, name: 'member' });
  assert.equal(joined.status, 200);
  const record = JSON.parse(fs.readFileSync(path.join(member.dir, 'device-link.json'), 'utf8'));
  const reverseKey = record.memberViewKey;
  assert.match(reverseKey, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await member.call('GET', '/api/agents/status', undefined, reverseKey)).status, 200);
  assert.equal((await member.call('GET', '/api/device-keys', undefined, reverseKey)).status, 403);
  assert.equal((await member.call('POST', '/api/device-link/offer', { address: member.base })).status, 200);
  const offered = await home.call('GET', '/api/device-offers');
  assert.equal(offered.value.offers.length, 1);
  assert.equal(offered.value.offers[0].deviceId, joined.value.deviceId);
  assert.equal(offered.value.offers[0].viewKey, reverseKey);
  const key = JSON.parse(fs.readFileSync(path.join(member.dir, 'hub-device-key.json'), 'utf8')).token;
  for (const other of [key, record.viewKey]) assert.equal((await member.call('GET', '/api/agents/status', undefined, other)).status, 401);
  const oldRecord = { ...record };
  delete oldRecord.memberViewKey;
  fs.writeFileSync(path.join(member.dir, 'device-link.json'), JSON.stringify(oldRecord), { mode: 0o600 });
  assert.equal((await member.call('GET', '/api/agents/status', undefined, reverseKey)).status, 401);
  for (const other of [key, record.viewKey]) assert.equal((await member.call('GET', '/api/agents/status', undefined, other)).status, 401);
  fs.writeFileSync(path.join(member.dir, 'device-link.json'), JSON.stringify(record), { mode: 0o600 });
  assert.equal((await member.call('GET', '/api/agents/status', undefined, reverseKey)).status, 200);
  assert.equal((await home.call('GET', '/api/device-offers', undefined, key)).status, 403);
  assert.equal((await home.call('POST', '/api/device-offers', { address: member.base, name: 'member', viewKey: reverseKey }, TOKEN)).status, 403);
  assert.equal((await home.call('POST', '/api/device-offers', { address: 'https://host/path', name: 'bad', viewKey: reverseKey }, key)).status, 400);
  assert.deepEqual((await home.call('GET', '/api/device-offers')).value, offered.value);
  const currentOffer = (await home.call('GET', '/api/device-offers')).value.offers[0];
  assert.equal((await home.call('DELETE', `/api/device-offers/${currentOffer.id}`, undefined, key)).status, 403);
  assert.equal((await home.call('DELETE', `/api/device-offers/${currentOffer.id}`)).status, 200);
  assert.equal((await member.call('POST', '/api/device-link/offer', { address: member.base })).status, 200);
  assert.equal((await member.call('POST', '/api/device-link/leave')).status, 200);
  assert.equal((await member.call('GET', '/api/agents/status', undefined, reverseKey)).status, 401);
  for (const other of [key, record.viewKey]) assert.equal((await member.call('GET', '/api/agents/status', undefined, other)).status, 401);
  assert.equal((await home.call('DELETE', `/api/device-keys/${joined.value.deviceId}`)).status, 200);
  assert.deepEqual((await home.call('GET', '/api/device-offers')).value.offers, []);
  assert.equal((await home.call('POST', '/api/device-offers', { address: member.base, name: 'member', viewKey: reverseKey }, key)).status, 401);
  assert.equal((await home.call('GET', '/api/device-offers', undefined, key)).status, 401);
  assert.equal((await home.call('DELETE', '/api/device-offers/anything', undefined, key)).status, 401);
  await member.call('GET', '/api/device-link');
  await member.call('POST', '/api/device-link/offer', { address: member.base });
  await home.call('DELETE', '/api/device-offers/anything');
  const logs = [home, member].map(h => fs.readFileSync(path.join(h.dir, 'server-log.jsonl'), 'utf8')).join('\n');
  for (const [method, status] of [['POST', 201], ['POST', 400], ['POST', 401], ['POST', 403], ['DELETE', 200], ['DELETE', 401], ['DELETE', 403]]) {
    assert.ok(home.offerResponses.some(response => response.method === method && response.status === status));
  }
  assert.equal(home.offerResponses.map(response => response.body).join('\n').includes(reverseKey), false);
  assert.equal(responses.join('\n').includes(reverseKey), false);
  assert.equal(logs.includes(reverseKey), false);
});

test('leaving closes the linked main event stream before later group messages', async t => {
  const home = await fixture(t);
  const member = await fixture(t);
  const code = await home.call('POST', '/api/device-pair/codes', { address: home.base });
  assert.equal((await member.call('POST', '/api/device-link/join', { linkCode: code.value.linkCode, name: 'member' })).status, 200);
  const { memberViewKey } = JSON.parse(fs.readFileSync(path.join(member.dir, 'device-link.json'), 'utf8'));
  const phoneCode = await member.call('POST', '/api/phone/codes');
  assert.equal(phoneCode.status, 200);
  const phone = await member.call('POST', '/api/phone/pair', { code: phoneCode.value.code, name: 'phone' }, null);
  assert.equal(phone.status, 200);
  const streams = [];
  for (const token of [memberViewKey, phone.value.token, TOKEN]) {
    const stream = await new Promise((resolve, reject) => {
      const request = http.get(`${member.base}${token === phone.value.token ? '/api/v1' : '/api'}/group/events`, { headers: { Authorization: `Bearer ${token}` } }, response => resolve(response));
      request.once('error', reject);
    });
    assert.equal(stream.statusCode, 200);
    const entry = { stream, data: '', closed: false };
    stream.on('data', chunk => { entry.data += chunk.toString(); });
    stream.once('close', () => { entry.closed = true; });
    t.after(() => stream.destroy());
    streams.push(entry);
  }
  const before = 'linked-stream-before-leave';
  assert.equal((await member.call('POST', '/api/group/chat', { message: before })).status, 200);
  for (let i = 0; i < 100 && !streams.every(entry => entry.data.includes(before)); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(streams.every(entry => entry.data.includes(before)));
  assert.equal((await member.call('POST', '/api/device-link/leave')).status, 200);
  const after = 'linked-stream-after-leave';
  assert.equal((await member.call('POST', '/api/group/chat', { message: after })).status, 200);
  for (let i = 0; i < 100 && !(streams[0].closed && streams.slice(1).every(entry => entry.data.includes(after))); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(streams[0].closed, true);
  assert.equal(streams[0].data.includes(after), false);
  for (const entry of streams.slice(1)) {
    assert.equal(entry.closed, false);
    assert.equal(entry.data.includes(after), true);
  }
});

test('cards are memory-only across a new backend owner', () => {
  const first = new DeviceOffers({});
  first.add('device-a', { address: 'https://member.example', name: 'member', viewKey: VIEW });
  assert.equal(first.list().length, 1);
  assert.deepEqual(new DeviceOffers({}).list(), []);
  const empty = new DeviceOffers({});
  empty.revoke('device-a');
  assert.deepEqual(empty.list(), []);
});

test('offer route enforces each credential, rejects forged identity, and retains only current cards', async t => {
  const home = await fixture(t);
  const makeDevice = async name => {
    const code = await home.call('POST', '/api/device-pair/codes');
    return (await home.call('POST', '/api/device-pair/pair', { code: code.value.code, name }, null)).value;
  };
  const a = await makeDevice('a');
  const b = await makeDevice('b');
  const phone = home.ctx.phoneKeys.pair(home.ctx.phoneKeys.createCode().code, 'phone').token;
  const scoped = home.ctx.scopedTokens.create('mouse');
  const body = { address: 'https://member.example', name: 'a', viewKey: 'z'.repeat(43) };
  for (const token of [TOKEN, phone, scoped, a.viewKey]) {
    assert.equal((await home.call('POST', '/api/device-offers', body, token)).status, 403);
  }
  for (const token of [a.device.key, phone, scoped, a.viewKey]) {
    assert.equal((await home.call('GET', '/api/device-offers', undefined, token)).status, 403);
    assert.equal((await home.call('DELETE', '/api/device-offers/anything', undefined, token)).status, 403);
  }
  for (const token of [null, 'wrong']) {
    assert.equal((await home.call('POST', '/api/device-offers', body, token)).status, 401);
    assert.equal((await home.call('GET', '/api/device-offers', undefined, token)).status, 401);
    assert.equal((await home.call('DELETE', '/api/device-offers/anything', undefined, token)).status, 401);
  }
  assert.equal((await home.call('POST', '/api/device-offers', body, a.device.key)).status, 201);
  const original = (await home.call('GET', '/api/device-offers')).value.offers[0];
  for (const bad of [{ ...body, address: 'https://member.example/path' }, { ...body, address: 'ftp://member.example' },
    { ...body, name: '' }, { ...body, name: 'bad\nname' }, { ...body, viewKey: 'bad' }]) {
    assert.equal((await home.call('POST', '/api/device-offers', bad, a.device.key)).status, 400);
    assert.deepEqual((await home.call('GET', '/api/device-offers')).value.offers, [original]);
  }
  assert.equal((await home.call('POST', '/api/device-offers', { ...body, name: 'b' }, b.device.key)).status, 201);
  const both = (await home.call('GET', '/api/device-offers')).value.offers;
  assert.equal(both.length, 2);
  assert.equal((await home.call('POST', '/api/device-offers', { ...body, deviceId: a.device.id }, b.device.key)).status, 400);
  assert.deepEqual((await home.call('GET', '/api/device-offers')).value.offers, both);
  assert.equal((await home.call('POST', '/api/device-offers', { ...body, name: 'new a' }, a.device.key)).status, 201);
  const current = (await home.call('GET', '/api/device-offers')).value.offers;
  assert.equal(current.length, 2);
  assert.equal(current.find(offer => offer.deviceId === a.device.id).name, 'new a');
  assert.equal(current.find(offer => offer.deviceId === b.device.id).name, 'b');
  assert.equal((await home.call('DELETE', `/api/device-offers/${original.id}`)).status, 404);
  assert.equal((await home.call('DELETE', `/api/device-keys/${a.device.id}`)).status, 200);
  assert.deepEqual((await home.call('GET', '/api/device-offers')).value.offers.map(offer => offer.deviceId), [b.device.id]);
  const remaining = (await home.call('GET', '/api/device-offers')).value.offers[0];
  assert.equal((await home.call('DELETE', `/api/device-offers/${remaining.id}`)).status, 200);
  assert.deepEqual((await home.call('GET', '/api/device-offers')).value.offers, []);
  assert.equal((await home.call('DELETE', `/api/device-keys/${b.device.id}`)).status, 200);
  assert.deepEqual((await home.call('GET', '/api/device-offers')).value.offers, []);
});

test('offer preserves local files and reports old link and upstream failures', async t => {
  let offerStatus = 201;
  const h = owner(t, { fetch: async (url) => {
    if (url.endsWith('/api/group-names')) return { ok: true, json: async () => ({ app: 'Group' }) };
    if (url.endsWith('/api/device-offers')) {
      if (offerStatus === 0) throw new Error('offline');
      return { status: offerStatus, ok: offerStatus === 201 };
    }
    return { status: 200, ok: true, json: async () => ({ device: { id: 'device-id', key: KEY, name: 'member' }, viewKey: VIEW }) };
  } });
  await h.link.join(h.makeCode(), 'member');
  const files = Object.values(h.link.files);
  const before = files.map(file => fs.readFileSync(file));
  assert.deepEqual(await h.link.offer('https://member.example'), { offered: true });
  offerStatus = 401;
  await assert.rejects(h.link.offer('https://member.example'), { code: 'revoked' });
  for (offerStatus of [0, 500]) await assert.rejects(h.link.offer('https://member.example'), { code: 'unreachable' });
  await assert.rejects(h.link.offer('https://member.example/path'), { code: 'invalid_address' });
  assert.deepEqual(files.map(file => fs.readFileSync(file)), before);
  const old = JSON.parse(before[1]);
  delete old.memberViewKey;
  fs.writeFileSync(h.link.files.record, JSON.stringify(old), { mode: 0o600 });
  await assert.rejects(h.link.offer('https://member.example'), { code: 'rejoin_required' });
});

test('address-bearing code is one line; invalid address preserves active code', async t => {
  const h = await fixture(t);
  const original = await h.call('POST', '/api/device-pair/codes', { address: h.base });
  assert.equal(original.status, 200);
  assert.match(original.value.linkCode, /^mc-link-v1\.[A-Za-z0-9_-]+$/);
  assert.equal(codec.decode(original.value.linkCode).code, original.value.code);
  for (const address of ['ftp://host', 'http://user:pass@host', 'http://host/path', 'https://host/?a=1']) {
    assert.equal((await h.call('POST', '/api/device-pair/codes', { address })).status, 400);
  }
  assert.equal((await h.call('POST', '/api/device-pair/pair', { code: original.value.code, name: 'member' }, null)).status, 200);
  const old = await h.call('POST', '/api/device-pair/codes');
  assert.equal(Object.hasOwn(old.value, 'linkCode'), false);
});

test('successful join writes private files, reports no secrets, and leave keeps remote key', async t => {
  const h = owner(t);
  const code = h.makeCode();
  const result = await h.link.join(code, 'member');
  assert.equal(result.needsRestart, true);
  assert.equal(h.calls.length, 2);
  const config = JSON.parse(fs.readFileSync(h.link.files.config, 'utf8'));
  assert.equal(config.group.name, 'Group');
  assert.equal(config.group.room, 'group-dev');
  assert.deepEqual(JSON.parse(fs.readFileSync(h.link.files.key, 'utf8')), { token: KEY });
  const state = h.link.status();
  assert.equal(state.linked, true);
  const before = Object.values(h.link.files).map(file => fs.readFileSync(file));
  for (const nextCode of [h.makeCode(), 'bad']) {
    await assert.rejects(h.link.join(nextCode, 'member'), { code: 'already_configured' });
  }
  assert.equal(h.calls.length, 2);
  assert.deepEqual(Object.values(h.link.files).map(file => fs.readFileSync(file)), before);
  const text = JSON.stringify({ result, state });
  for (const secret of [code, KEY, VIEW, h.dir]) assert.equal(text.includes(secret), false);
  assert.deepEqual(await h.link.leave(), { linked: false, needsRestart: true });
  assert.equal(h.calls.length, 2);
  assert.equal(fs.existsSync(h.link.files.config), false);
  assert.equal(fs.existsSync(h.link.files.key), false);
  assert.equal(fs.existsSync(h.link.files.record), false);
  assert.deepEqual(await h.link.leave(), { linked: false, needsRestart: false });
});

for (const [label, status, value, expected] of [
  ['401', 401, {}, 'invalid_code'], ['invalid name', 400, {}, 'invalid_name'],
  ['server error', 500, {}, 'unreachable'], ['missing keys', 200, { device: {} }, 'unreachable'],
  ['same key twice', 200, { device: { id: 'id', name: 'member', key: KEY }, viewKey: KEY }, 'unreachable'],
]) {
  test(`upstream ${label} leaves local files untouched`, async t => {
    const h = owner(t, { fetch: async () => ({ status, ok: status === 200, json: async () => value }) });
    await assert.rejects(h.link.join(h.makeCode(), 'member'), { code: expected });
    assert.deepEqual(fs.readdirSync(h.dir), []);
  });
}

test('network failure and timeout leave local files untouched', async t => {
  for (const error of [new Error('network'), Object.assign(new Error('timeout'), { name: 'TimeoutError' })]) {
    const h = owner(t, { fetch: async () => { throw error; } });
    await assert.rejects(h.link.join(h.makeCode(), 'member'), { code: 'unreachable' });
    assert.deepEqual(fs.readdirSync(h.dir), []);
  }
});

test('malformed code, existing config, previous key and incomplete leave never send a request', async t => {
  const h = owner(t);
  await assert.rejects(h.link.join('bad', 'member'), { code: 'invalid_code' });
  fs.writeFileSync(h.link.files.config, 'manual', { mode: 0o600 });
  await assert.rejects(h.link.join(h.makeCode(), 'member'), { code: 'already_configured' });
  await assert.rejects(h.link.join('bad', 'member'), { code: 'already_configured' });
  fs.unlinkSync(h.link.files.config);
  fs.writeFileSync(h.link.files.key, 'existing', { mode: 0o600 });
  await assert.rejects(h.link.join(h.makeCode(), 'member'), { code: 'existing_key' });
  await assert.rejects(h.link.join('bad', 'member'), { code: 'existing_key' });
  assert.equal(h.calls.length, 0);
  fs.unlinkSync(h.link.files.key);
  await h.link.join(h.makeCode(), 'member');
  fs.unlinkSync(h.link.files.config);
  const before = h.calls.length;
  await assert.rejects(h.link.join(h.makeCode(), 'member'), { code: 'leave_incomplete' });
  await assert.rejects(h.link.join('bad', 'member'), { code: 'leave_incomplete' });
  assert.equal(h.calls.length, before);
  assert.deepEqual(await h.link.leave(), { linked: false, needsRestart: true });
});

test('existing local device keys, unusable key store and own code refuse before network', async t => {
  const h = owner(t);
  h.keys.list = () => [{ id: 'issued' }];
  await assert.rejects(h.link.join(h.makeCode(), 'member'), { code: 'main_device' });
  await assert.rejects(h.link.join('bad', 'member'), { code: 'main_device' });
  h.keys.list = () => { throw new Error('unreadable'); };
  await assert.rejects(h.link.join(h.makeCode(), 'member'), { code: 'local_unavailable' });
  h.keys.list = () => [];
  const isCurrent = h.pairing.isCurrent;
  h.pairing.isCurrent = () => { throw new Error('unavailable'); };
  await assert.rejects(h.link.join(h.makeCode(), 'member'), { code: 'local_unavailable' });
  h.pairing.isCurrent = isCurrent;
  const own = h.pairing.createCode('http://127.0.0.1:4321');
  await assert.rejects(h.link.join(own.linkCode, 'member'), { code: 'own_code' });
  assert.equal(h.pairing.isCurrent(own.code), true);
  assert.equal(h.calls.length, 0);
});

for (const file of ['config', 'key']) {
  test(`modified ${file} prevents exit without changing files`, async t => {
    const h = owner(t);
    await h.link.join(h.makeCode(), 'member');
    fs.appendFileSync(h.link.files[file], 'x');
    const before = Object.values(h.link.files).map(file => fs.readFileSync(file));
    assert.equal(h.link.status().filesMatch, false);
    await assert.rejects(h.link.leave(), { code: 'files_changed' });
    assert.deepEqual(Object.values(h.link.files).map(file => fs.readFileSync(file)), before);
  });
}

for (const kind of ['config', 'key']) {
  for (const action of ['join', 'leave', 'status']) {
    test(`unowned 644 ${kind} ${action} does not read or change it`, { skip: process.platform === 'win32' }, async t => {
      const h = owner(t);
      const file = h.link.files[kind];
      fs.writeFileSync(file, 'hand-written', { mode: 0o644 });
      fs.chmodSync(file, 0o644);
      const read = fs.readFileSync;
      fs.readFileSync = function(value, ...args) {
        if (value === file) throw new Error('unexpected file read');
        return read.call(this, value, ...args);
      };
      try {
        if (action === 'join') await assert.rejects(h.link.join(h.makeCode(), 'member'),
          { code: kind === 'config' ? 'already_configured' : 'existing_key' });
        else if (action === 'leave' && kind === 'config') await assert.rejects(h.link.leave(), { code: 'files_changed' });
        else if (action === 'leave') assert.deepEqual(await h.link.leave(), { linked: false, needsRestart: false });
        else assert.equal(h.link.status().linked, false);
      } finally { fs.readFileSync = read; }
      assert.equal(h.calls.length, 0);
      assert.equal(fs.readFileSync(file, 'utf8'), 'hand-written');
      assert.equal(fs.statSync(file).mode & 0o777, 0o644);
      assert.deepEqual(fs.readdirSync(h.dir), [path.basename(file)]);
    });
  }
}

test('unowned config is not removed on leave', async t => {
  const h = owner(t);
  fs.writeFileSync(h.link.files.config, 'hand-written', { mode: 0o600 });
  await assert.rejects(h.link.leave(), { code: 'files_changed' });
  assert.equal(fs.readFileSync(h.link.files.config, 'utf8'), 'hand-written');
});

test('in-flight join refuses another join or leave', async t => {
  let release, entered;
  const called = new Promise(resolve => { entered = resolve; });
  const h = owner(t, { fetch: async () => { entered(); await new Promise(resolve => { release = resolve; }); return { status: 401, ok: false }; } });
  const joining = h.link.join(h.makeCode(), 'member');
  await called;
  await assert.rejects(h.link.join(h.makeCode(), 'member'), { code: 'busy' });
  await assert.rejects(h.link.join('bad', 'member'), { code: 'busy' });
  await assert.rejects(h.link.leave(), { code: 'busy' });
  release(); await assert.rejects(joining, { code: 'invalid_code' });
});

test('in-flight leave refuses valid and malformed joins', async t => {
  const h = owner(t);
  await h.link.join(h.makeCode(), 'member');
  const calls = h.calls.length;
  const leaving = h.link.leave();
  const valid = h.link.join(h.makeCode(), 'member');
  const invalid = h.link.join('bad', 'member');
  await assert.rejects(valid, { code: 'busy' });
  await assert.rejects(invalid, { code: 'busy' });
  await leaving;
  assert.equal(h.calls.length, calls);
});

test('real routes only accept the server token and never return the link code or keys', async t => {
  const h = await fixture(t);
  const pairCode = await h.call('POST', '/api/device-pair/codes');
  const paired = await h.call('POST', '/api/device-pair/pair', { code: pairCode.value.code, name: 'member' }, null);
  const phone = h.ctx.phoneKeys.pair(h.ctx.phoneKeys.createCode().code, 'phone').token;
  const scoped = h.ctx.scopedTokens.create('mouse');
  const tokens = [phone, scoped, paired.value.viewKey, paired.value.device.key];
  for (const [method, route, body] of [['GET', '/api/device-link'], ['GET', '/api/device-link/connection'], ['POST', '/api/device-link/join', {}], ['POST', '/api/device-link/leave', {}], ['POST', '/api/device-link/offer', {}]]) {
    for (const token of tokens) assert.equal((await h.call(method, route, body, token)).status, 403);
    for (const token of [null, 'wrong']) assert.equal((await h.call(method, route, body, token)).status, 401);
  }
  const response = await h.call('GET', '/api/device-link');
  assert.equal(response.status, 200);
  for (const secret of [paired.value.viewKey, paired.value.device.key, pairCode.value.code]) assert.equal(response.text.includes(secret), false);
});

test('MCP does not expose a device-link connection tool', async t => {
  const h = await fixture(t);
  const client = new Client({ name: 'device-link-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${h.base}/mcp/crew`), {
    requestInit: { headers: { Authorization: `Bearer ${TOKEN}`, 'X-Mousecrew-Agent': 'mouse' } },
  });
  await client.connect(transport);
  t.after(() => client.close());
  const tools = await client.listTools();
  assert.equal(tools.tools.some(tool => /device.?link/i.test(tool.name)), false);
  const reply = await client.callTool({ name: 'device_link_connection', arguments: {} });
  assert.equal(reply.isError, true);
});

test('two real backend routers exchange keys, read the group name, and keep secrets out of responses and persisted logs', async t => {
  const main = await fixture(t), member = await fixture(t);
  assert.equal((await main.call('PUT', '/api/group-names', { group: 'app', name: '主设备群' })).status, 200);
  const issued = await main.call('POST', '/api/device-pair/codes', { address: main.base });
  const joined = await member.call('POST', '/api/device-link/join', { linkCode: issued.value.linkCode, name: 'member' });
  assert.equal(joined.status, 200);
  assert.equal(joined.value.needsRestart, true);
  const config = JSON.parse(fs.readFileSync(path.join(member.dir, 'home-bridge.json'), 'utf8'));
  assert.equal(config.group.name, '主设备群');
  const key = JSON.parse(fs.readFileSync(path.join(member.dir, 'hub-device-key.json'), 'utf8')).token;
  const record = JSON.parse(fs.readFileSync(path.join(member.dir, 'device-link.json'), 'utf8'));
  const status = await member.call('GET', '/api/device-link');
  assert.equal(status.value.linked, true);
  const connection = await member.call('GET', '/api/device-link/connection');
  assert.equal(connection.status, 200);
  assert.deepEqual(connection.value, { address: main.base, mainName: record.mainName, viewKey: record.viewKey });
  const forward = new LinkForward(main.base);
  const port = await forward.start();
  t.after(() => forward.stop());
  const endpoint = `http://127.0.0.1:${port}/api/agents/status`;
  for (const headers of [{}, { Authorization: 'Bearer wrong' }]) {
    assert.equal((await fetch(endpoint, { headers })).status, 401);
  }
  assert.equal((await fetch(endpoint, { headers: { Authorization: `Bearer ${record.viewKey}` } })).status, 200);
  const configFile = path.join(member.dir, 'home-bridge.json');
  const saved = fs.readFileSync(configFile);
  fs.appendFileSync(configFile, 'x');
  const unavailable = await member.call('GET', '/api/device-link/connection');
  assert.equal(unavailable.status, 409);
  assert.equal(unavailable.text.includes(record.viewKey), false);
  const refused = await member.call('POST', '/api/device-link/leave');
  assert.equal(refused.status, 409); assert.equal(refused.value.error, 'files_changed');
  fs.writeFileSync(configFile, saved);
  const left = await member.call('POST', '/api/device-link/leave');
  assert.equal(left.status, 200); assert.equal(left.value.needsRestart, true);
  const missing = await member.call('GET', '/api/device-link/connection');
  assert.deepEqual(missing.value, { error: 'not_linked' });
  assert.equal(missing.status, 409);
  const devices = await main.call('GET', '/api/device-keys');
  assert.ok(devices.value.devices.some(item => item.id === joined.value.deviceId));
  const reused = await member.call('POST', '/api/device-link/join', { linkCode: issued.value.linkCode, name: 'member' });
  assert.equal(reused.status, 401); assert.equal(reused.value.error, 'invalid_code');
  const logs = [main, member].map(h => fs.readFileSync(path.join(h.dir, 'server-log.jsonl'), 'utf8')).join('\n');
  const visible = joined.text + status.text + refused.text + left.text + reused.text + logs;
  for (const secret of [issued.value.code, issued.value.linkCode, key, record.viewKey]) assert.equal(visible.includes(secret), false);
});

test('real leave and rejoin replaces a stale linked device and its forwarding port', async t => {
  const first = await fixture(t), second = await fixture(t), member = await fixture(t);
  const firstCode = await first.call('POST', '/api/device-pair/codes', { address: first.base });
  const firstJoin = await member.call('POST', '/api/device-link/join', { linkCode: firstCode.value.linkCode, name: 'member' });
  assert.equal(firstJoin.status, 200);
  const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, mainFrame: {}, send() {} } };
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  const server = { connection: () => ({ baseUrl: member.base, token: TOKEN }),
    deviceStatus: () => ({ state: 'ready' }), onStatus: () => () => {} };
  const devices = new DeviceService({ registry: new DeviceRegistry({ file: path.join(member.dir, 'devices.json') }), server,
    mainWindow: () => window, sendEvent() {}, restartLocal: async () => {}, socketRoot: path.join(member.dir, 'socket') });
  t.after(() => devices.destroy());
  devices.setLinkService(new DeviceLinkService({ server }));
  await devices.linkRefresh;
  const old = devices.listDevices(event).find(item => item.kind === 'link');
  assert.ok(old);
  const oldConnection = devices.connection(event, old.id);
  assert.equal((await member.call('POST', '/api/device-link/leave')).status, 200);
  assert.ok(devices.listDevices(event).some(item => item.id === old.id));
  const secondCode = await second.call('POST', '/api/device-pair/codes', { address: second.base });
  const secondJoin = await member.call('POST', '/api/device-link/join', { linkCode: secondCode.value.linkCode, name: 'member' });
  assert.equal(secondJoin.status, 200);
  let firstHits = 0, secondHits = 0;
  const marker = '/healthz?switch-proof';
  first.server.on('request', req => { if (req.url === marker) firstHits += 1; });
  second.server.on('request', req => { if (req.url === marker) secondHits += 1; });
  await devices.refreshLink();
  const links = devices.listDevices(event).filter(item => item.kind === 'link');
  assert.equal(links.length, 1);
  assert.notEqual(links[0].id, old.id);
  await assert.rejects(fetch(`${oldConnection.baseUrl}/healthz`));
  const current = devices.connection(event, links[0].id);
  assert.notEqual(current.baseUrl, oldConnection.baseUrl);
  assert.equal((await fetch(current.baseUrl + marker)).status, 200);
  assert.equal(firstHits, 0);
  assert.equal(secondHits, 1);
  await devices.destroy();
});

test('file errors return only the safe category and file, without raw errors in responses or logs', async t => {
  const main = await fixture(t), member = await fixture(t);
  for (const [kind, name] of [['key', 'hub-device-key.json'], ['record', 'device-link.json'], ['config', 'home-bridge.json']]) {
    const issued = await main.call('POST', '/api/device-pair/codes', { address: main.base });
    const target = path.join(member.dir, name);
    const original = fs.openSync;
    let refused = false, response;
    fs.openSync = function (file, flags, ...args) {
      if (file === target && flags === 'wx') {
        refused = true;
        throw Object.assign(new Error(`EACCES ${target}`), { code: 'EACCES' });
      }
      return original.call(this, file, flags, ...args);
    };
    try { response = await member.call('POST', '/api/device-link/join', { linkCode: issued.value.linkCode, name: 'member' }); }
    finally { fs.openSync = original; }
    assert.equal(refused, true);
    assert.equal(response.status, 503);
    assert.deepEqual(response.value, { error: 'write_failed', file: kind });
    const logs = [main, member].map(h => fs.readFileSync(path.join(h.dir, 'server-log.jsonl'), 'utf8')).join('\n');
    for (const secret of ['EACCES', target, issued.value.code, issued.value.linkCode]) {
      assert.equal((response.text + logs).includes(secret), false);
    }
  }
  const issued = await main.call('POST', '/api/device-pair/codes', { address: main.base });
  assert.equal((await member.call('POST', '/api/device-link/join', { linkCode: issued.value.linkCode, name: 'member' })).status, 200);
  const target = path.join(member.dir, 'hub-device-key.json');
  const key = JSON.parse(fs.readFileSync(target, 'utf8')).token;
  const viewKey = JSON.parse(fs.readFileSync(path.join(member.dir, 'device-link.json'), 'utf8')).viewKey;
  const original = fs.unlinkSync;
  let refused = false, response;
  fs.unlinkSync = function (file) {
    if (file === target) {
      refused = true;
      throw Object.assign(new Error(`EACCES ${target}`), { code: 'EACCES' });
    }
    return original.call(this, file);
  };
  try { response = await member.call('POST', '/api/device-link/leave'); }
  finally { fs.unlinkSync = original; }
  assert.equal(refused, true);
  assert.equal(response.status, 503);
  assert.deepEqual(response.value, { error: 'delete_failed', file: 'key' });
  const logs = [main, member].map(h => fs.readFileSync(path.join(h.dir, 'server-log.jsonl'), 'utf8')).join('\n');
  for (const secret of ['EACCES', target, issued.value.code, issued.value.linkCode, key, viewKey]) {
    assert.equal((response.text + logs).includes(secret), false);
  }
  assert.equal((await member.call('POST', '/api/device-link/leave')).status, 200);
});

test('viewing key cannot invoke the local join route', async t => {
  const h = await fixture(t);
  const code = await h.call('POST', '/api/device-pair/codes');
  const paired = await h.call('POST', '/api/device-pair/pair', { code: code.value.code, name: 'viewer' }, null);
  assert.equal(paired.status, 200);
  const connection = await h.call('GET', '/api/device-link/connection', undefined, paired.value.viewKey);
  assert.equal(connection.status, 403);
  const result = await h.call('POST', '/api/device-link/join', { linkCode: 'invalid', name: 'other' }, paired.value.viewKey);
  assert.equal(result.status, 403);
  assert.deepEqual(result.value, { error: 'forbidden' });
});

for (const codeKind of ['bad', 'valid']) test(`existing SSH-written bridge and key refuse ${codeKind} code without network or file changes`, async t => {
  const h = owner(t);
  const config = JSON.stringify({ kind: 'mousecrew', privateUrl: 'http://127.0.0.1:1234',
    publicUrl: 'http://127.0.0.1:1234', tokenFile: 'hub-device-key.json',
    group: { room: 'group-dev', name: '工单群', members: [] } }) + '\n';
  const key = JSON.stringify({ token: 'ssh-key-fixture' }) + '\n';
  fs.writeFileSync(h.link.files.config, config, { mode: 0o600 });
  fs.writeFileSync(h.link.files.key, key, { mode: 0o600 });
  await assert.rejects(h.link.join(codeKind === 'valid' ? h.makeCode() : 'bad', 'member'), { code: 'already_configured' });
  assert.equal(h.calls.length, 0);
  assert.equal(fs.readFileSync(h.link.files.config, 'utf8'), config);
  assert.equal(fs.readFileSync(h.link.files.key, 'utf8'), key);
});
