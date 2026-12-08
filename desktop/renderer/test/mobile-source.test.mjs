import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebDeviceSource, phoneStorageKey, phoneHandoffCookie, invalidPairMessage, removedPhoneMessage } from '../mobile/webDeviceSource.js';
import { phoneDeviceKey, phoneDevicePrefix } from '../mobile/phoneDevices.js';
import { createDeviceClient } from '../src/deviceClient.js';
import { subscribeSSE } from '../src/sse.js';
import { outdatedDeviceDetail } from '../mobile/phoneApiVersion.js';

function browser(hash = '', stored = '', standalone = false) {
  const location = { origin: 'https://home.example', pathname: '/m/', search: '', hash };
  const document = new EventTarget(); document.visibilityState = 'visible';
  const cookies = new Map(), cookieWrites = [];
  Object.defineProperty(document, 'cookie', {
    get: () => [...cookies].map(([key, value]) => `${key}=${value}`).join('; '),
    set(value) { cookieWrites.push(value); const [entry] = value.split(';'), equal = entry.indexOf('='); const name = entry.slice(0, equal); if (/Max-Age=0(?:;|$)/.test(value)) cookies.delete(name); else cookies.set(name, entry.slice(equal + 1)); },
  });
  const values = new Map(stored ? [[phoneStorageKey, stored]] : []);
  return { location, document, cookieWrites, navigator: { standalone }, matchMedia: () => ({ matches: false }),
    history: { replaceState(_state, _unused, url) { assert.equal(url, '/m/'); location.hash = ''; } },
    localStorage: { get length() { return values.size; }, key: index => [...values.keys()][index] ?? null, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) },
  };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const health = () => Response.json({ capabilities: [], apiVersions: ['v1'] });

function setup(t, hash = '', token = 'fixture-phone', standalone = false) {
  const b = browser(hash, token, standalone);
  const previous = globalThis.location; globalThis.location = b.location;
  t.after(() => { if (previous === undefined) delete globalThis.location; else globalThis.location = previous; });
  return b;
}

test('unpaired source has one home, no bridge and no network activity', async t => {
  const b = setup(t, '', ''); let requests = 0;
  const source = createWebDeviceSource(b, () => { requests++; }); t.after(source.dispose);
  await source.start();
  assert.equal(source.devices().length, 1); assert.equal(source.localBridge('home'), undefined);
  assert.equal(source.session().phase, 'welcome'); assert.throws(() => source.connection('home'), /扫码/);
  source.retry('home'); assert.equal(requests, 0);
});

test('pair entry removes fragment before the request and persists the credential for a fresh source', async t => {
  const b = setup(t, '#pair=fixture-pair-code', ''); const calls = [];
  const source = createWebDeviceSource(b, async (url, options) => {
    calls.push({ url, options });
    assert.equal(b.location.hash, '');
    if (url.endsWith('/healthz')) return health();
    assert.deepEqual(JSON.parse(options.body), { code: 'fixture-pair-code', name: '' });
    assert.equal(options.redirect, 'error'); assert.equal(new Headers(options.headers).has('Authorization'), false);
    return Response.json({ token: 'fixture-paired', phone: { id: 'p1', name: '' } });
  }); t.after(source.dispose);
  await source.start(); await tick();
  assert.equal(source.session().phase, 'connected');
  assert.equal(b.localStorage.getItem(phoneStorageKey), 'fixture-paired');
  assert.deepEqual(source.connection('home'), { baseUrl: b.location.origin, token: 'fixture-paired' });
  const reopened = createWebDeviceSource(b, async () => health()); t.after(reopened.dispose);
  await reopened.start(); assert.equal(reopened.connection('home').token, 'fixture-paired');
  assert.ok(calls.every(call => !call.url.includes('fixture-pair')));
});

test('pair entry strip preserves the current history state (365: 不冲掉导航层标记)', async t => {
  const b = setup(t, '#pair=fixture-pair-code', '');
  const marker = { mnav: 0 }, seen = [];
  b.history.state = marker;
  b.history.replaceState = (state, _unused, url) => { seen.push(state); b.location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : ''; };
  const source = createWebDeviceSource(b, async url => url.endsWith('/healthz') ? health() : Response.json({ token: 'fixture-paired', phone: { id: 'p1', name: '' } })); t.after(source.dispose);
  await source.start(); await tick();
  assert.equal(source.session().phase, 'connected');
  assert.ok(seen.length >= 1 && seen.every(state => state === marker), JSON.stringify(seen));
});

test('Safari HTTPS pairing writes a one-day host-only handoff and revocation deletes it', async t => {
  const b = setup(t, '#pair=fixture-code', '');
  const source = createWebDeviceSource(b, async url => url.endsWith('/healthz') ? health() : Response.json({ token: 'fixture-paired' })); t.after(source.dispose);
  await source.start();
  assert.equal(b.cookieWrites.at(-1), `${phoneHandoffCookie}=fixture-paired; Path=/m/; Secure; SameSite=Strict; Max-Age=86400`);
  assert.match(source.session().message, /可以加到主屏幕了/);
  source.unauthorized('home', 'fixture-paired');
  assert.equal(b.localStorage.getItem(phoneStorageKey), null); assert.equal(b.document.cookie, '');
  assert.equal(b.cookieWrites.at(-1), `${phoneHandoffCookie}=; Path=/m/; Secure; SameSite=Strict; Max-Age=0`);
});

test('HTTP pairing does not write a handoff cookie or promise home-screen transfer', async t => {
  const b = setup(t, '#pair=fixture-code', ''); b.location.origin = 'http://home.example';
  const source = createWebDeviceSource(b, async url => url.endsWith('/healthz') ? health() : Response.json({ token: 'fixture-paired' })); t.after(source.dispose);
  await source.start(); assert.equal(source.session().phase, 'connected');
  assert.deepEqual(b.cookieWrites, []); assert.equal(source.session().message, '');
});

test('a browser refusing cookies keeps pairing but does not promise automatic transfer', async t => {
  const b = setup(t, '#pair=fixture-code', '');
  const isolatedDocument = new EventTarget(); isolatedDocument.visibilityState = 'visible';
  Object.defineProperty(isolatedDocument, 'cookie', { get: () => '', set() {} }); b.document = isolatedDocument;
  const source = createWebDeviceSource(b, async url => url.endsWith('/healthz') ? health() : Response.json({ token: 'fixture-paired' })); t.after(source.dispose);
  await source.start(); assert.equal(source.session().phase, 'connected');
  assert.match(source.session().message, /需要粘贴配对链接/); assert.doesNotMatch(source.session().message, /fixture-paired/);
});

for (const viaMedia of [false, true]) test(`standalone receives and deletes handoff, display-mode=${viaMedia}`, async t => {
  const b = setup(t, '', '', !viaMedia); b.matchMedia = query => ({ matches: query === '(display-mode: standalone)' && viaMedia });
  b.document.cookie = `${phoneHandoffCookie}=fixture%2Bphone`;
  const source = createWebDeviceSource(b, async url => { assert.ok(url.endsWith('/healthz')); return health(); }); t.after(source.dispose);
  await source.start(); assert.equal(source.session().standalone, true); assert.equal(source.session().phase, 'connected');
  assert.equal(source.connection('home').token, 'fixture+phone'); assert.equal(b.localStorage.getItem(phoneStorageKey), 'fixture+phone');
  assert.equal(b.document.cookie, ''); assert.match(b.cookieWrites.at(-1), /Max-Age=0$/);
});

test('standalone keeps its existing key instead of replacing it from a handoff', async t => {
  const b = setup(t, '', 'fixture-current', true); b.document.cookie = `${phoneHandoffCookie}=fixture-older`;
  const source = createWebDeviceSource(b, async () => health()); t.after(source.dispose); await source.start();
  assert.equal(source.connection('home').token, 'fixture-current'); assert.equal(b.document.cookie, '');
});

test('Safari does not take a handoff, and malformed standalone handoffs return to welcome', async t => {
  const b = setup(t, '', ''); b.document.cookie = `${phoneHandoffCookie}=fixture-handoff`;
  const source = createWebDeviceSource(b, () => assert.fail('unpaired source must not fetch')); t.after(source.dispose); await source.start();
  assert.equal(source.session().phase, 'welcome'); assert.equal(b.localStorage.getItem(phoneStorageKey), null);
  b.navigator.standalone = true; b.document.cookie = `${phoneHandoffCookie}=%invalid`;
  const installed = createWebDeviceSource(b, () => assert.fail('malformed handoff must not fetch')); t.after(installed.dispose); await installed.start();
  assert.equal(installed.session().phase, 'welcome'); assert.equal(b.document.cookie, '');
});

for (const input of ['fixture-bare-code', 'https://home.example/m/#pair=fixture-link-code']) test(`standalone accepts ${input.includes('://') ? 'a same-origin full link' : 'a bare code'}`, async t => {
  const b = setup(t, '', '', true); const requests = [];
  const source = createWebDeviceSource(b, async (url, options) => {
    if (url.endsWith('/healthz')) return health(); requests.push({ url, body: JSON.parse(options.body) });
    return Response.json({ token: 'fixture-paired' });
  }); t.after(source.dispose); await source.start(); await source.pair(input);
  assert.deepEqual(requests, [{ url: 'https://home.example/api/v1/phone/pair', body: { code: input.includes('://') ? 'fixture-link-code' : input, name: '' } }]);
  assert.equal(b.localStorage.getItem(phoneStorageKey), 'fixture-paired'); assert.equal(b.document.cookie, '');
  assert.equal(source.session().phase, 'connected'); assert.equal(source.session().message, '');
});

test('foreign-origin and wrong-path pasted links never reach the pairing endpoint', async t => {
  const b = setup(t, '', '', true);
  const source = createWebDeviceSource(b, () => assert.fail('invalid link must not fetch')); t.after(source.dispose); await source.start();
  for (const input of ['https://other.example/m/#pair=code', 'https://home.example:444/m/#pair=code', 'https://home.example/other/#pair=code', 'https://user@home.example/m/#pair=code', 'https://home.example/m/', '']) {
    await source.pair(input); assert.equal(source.session().message, invalidPairMessage); assert.equal(source.session().phase, 'welcome');
  }
});

test('invalid pair removes code and never echoes server text or the code', async t => {
  const b = setup(t, '#pair=fixture-bad-code', '');
  const source = createWebDeviceSource(b, async () => Response.json({ error: 'fixture-bad-code secret echo' }, { status: 401 })); t.after(source.dispose);
  await source.start(); assert.equal(b.location.hash, '');
  assert.deepEqual(source.session(), { phase: 'welcome', message: invalidPairMessage, revision: 0, standalone: false });
  assert.equal(b.localStorage.getItem(phoneStorageKey), null);
});

test('web origin works, different origin is refused, desktop remains loopback-only', async t => {
  const b = setup(t); const source = createWebDeviceSource(b, async () => health()); t.after(source.dispose); await source.start(); await tick();
  let requests = 0;
  const fetcher = async (url, options) => { requests++; assert.equal(new URL(url).origin, b.location.origin); assert.equal(options.headers.Authorization, 'Bearer fixture-phone'); return Response.json({ ok: true }); };
  const good = createDeviceClient(source, 'home', fetcher); t.after(good.dispose);
  assert.deepEqual(await good.api('/api/agents/status'), { ok: true }); assert.equal(requests, 1);
  for (const changed of [{ kind: 'desktop' }, { connection: () => ({ baseUrl: 'https://elsewhere.example', token: 'fixture-phone' }) }, { origin: 'https://elsewhere.example' }]) {
    const denied = createDeviceClient({ ...source, ...changed }, 'home', fetcher); t.after(denied.dispose);
    await assert.rejects(denied.api('/api/agents/status'), /not ready/);
  }
  await assert.rejects(good.fetch('https://elsewhere.example/api/agents/status', { headers: { Authorization: 'Bearer fixture-phone' } }), /只能发给/);
  assert.equal(requests, 1);
});

test('401 from REST invalidates storage and returns to the welcome state', async t => {
  const b = setup(t); b.document.cookie = `${phoneHandoffCookie}=fixture-phone`; const source = createWebDeviceSource(b, async () => health()); t.after(source.dispose); await source.start(); await tick();
  const client = createDeviceClient(source, 'home', async () => Response.json({ error: 'unauthorized' }, { status: 401 })); t.after(client.dispose);
  await assert.rejects(client.api('/api/agents/status'));
  assert.equal(b.localStorage.getItem(phoneStorageKey), null);
  assert.equal(source.session().phase, 'welcome'); assert.equal(source.session().message, removedPhoneMessage);
  assert.equal(b.document.cookie, ''); await assert.rejects(client.connection());
});

test('the real SSE transport uses the same 401 boundary', async t => {
  const b = setup(t); b.document.cookie = `${phoneHandoffCookie}=fixture-phone`; const source = createWebDeviceSource(b, async () => health()); t.after(source.dispose); await source.start(); await tick();
  const client = createDeviceClient(source, 'home', async () => Response.json({ error: 'unauthorized' }, { status: 401 })); t.after(client.dispose);
  const stream = subscribeSSE({ route: '/api/group/events', getConnection: client.connection, fetchImpl: client.fetch, onEvent() {} });
  await tick(); stream.close(); await stream.done;
  assert.equal(source.session().message, removedPhoneMessage); assert.equal(b.localStorage.getItem(phoneStorageKey), null);
  assert.doesNotMatch(b.document.cookie, /mousecrew_phone_handoff=/);
});

test('other errors retain their meaning but never echo a credential', async t => {
  const b = setup(t); const source = createWebDeviceSource(b, async () => health()); t.after(source.dispose); await source.start(); await tick();
  let network = false;
  const client = createDeviceClient(source, 'home', async () => {
    if (network) throw new Error('network fixture-phone');
    return Response.json({ error: '小机在忙 fixture-phone', code: 'busy' }, { status: 409 });
  }); t.after(client.dispose);
  await assert.rejects(client.api('/api/chat'), error => error.message === '小机在忙 [已隐藏]' && error.status === 409 && error.code === 'busy');
  network = true; await assert.rejects(client.api('/api/chat'), error => error.message === 'network [已隐藏]');
  assert.equal(source.session().phase, 'connected');
});

test('returning visible immediately publishes a new connection, without a retry timer', async t => {
  const b = setup(t); const source = createWebDeviceSource(b, async () => health()); t.after(source.dispose); await source.start(); await tick();
  const client = createDeviceClient(source, 'home'); t.after(client.dispose);
  const states = []; client.subscribe(device => states.push(device.state)); const before = client.connection(); await before;
  b.document.visibilityState = 'hidden'; b.document.dispatchEvent(new Event('visibilitychange')); assert.deepEqual(states, ['offline']);
  b.document.visibilityState = 'visible'; b.document.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(states, ['offline', 'ready']); assert.notEqual(client.connection(), before);
  assert.deepEqual(await client.connection(), { baseUrl: b.location.origin, token: 'fixture-phone', phone: true });
});

const remoteRow = (baseUrl = 'https://server.tail-fixture.ts.net') => ({ id: baseUrl, name: 'Server', baseUrl, token: 'fixture-server-phone', residenceDevice: 'server-bridge-id' });
const offerFor = row => ({ id: 'offer-one', deviceName: row.name, url: row.baseUrl, code: 'fixture-server-code', expiresAt: new Date(Date.now() + 60000).toISOString(), residenceDevice: row.residenceDevice });
const saveRow = (b, row) => b.localStorage.setItem(phoneDeviceKey(row.id), JSON.stringify(row));
const offerFetcher = (offer, calls) => async (url, options) => {
  calls.push({ url, options });
  if (url.endsWith('/healthz')) return health();
  if (url.endsWith('/api/v1/phone/offers')) return Response.json({ offers: [offer] });
  if (url.endsWith('/api/v1/phone/pair')) return Response.json({ token: 'fixture-server-phone' });
  if (options.method === 'DELETE') return new Response(null, { status: 204 });
  throw new Error('unexpected route');
};

test('upgrade keeps the original home key and ignores only the damaged remote row', async t => {
  const b = setup(t), row = remoteRow(); saveRow(b, row);
  b.localStorage.setItem(phoneDevicePrefix + 'broken', '{bad-json');
  const source = createWebDeviceSource(b, async url => url.endsWith('/healthz') ? health() : Response.json({ offers: [] })); t.after(source.dispose);
  await source.start(); await tick();
  assert.equal(source.connection('home').token, 'fixture-phone');
  assert.deepEqual(source.connection(row.id), { baseUrl: row.baseUrl, token: row.token });
  assert.equal(source.devices().length, 2); assert.equal(b.localStorage.getItem(phoneStorageKey), 'fixture-phone');
  assert.equal(JSON.stringify(source.devices()).includes(row.token), false);
});

test('each client sends only its own key to its saved origin and refuses all other origins before networking', async t => {
  const b = setup(t), row = remoteRow(); saveRow(b, row);
  const source = createWebDeviceSource(b, async url => url.endsWith('/healthz') ? health() : Response.json({ offers: [] })); t.after(source.dispose); await source.start(); await tick();
  const calls = [], fetcher = async (url, options) => { calls.push({ url, token: new Headers(options.headers).get('Authorization') }); return Response.json({ ok: true }); };
  for (const [id, address, token] of [['home', b.location.origin, 'fixture-phone'], [row.id, row.baseUrl, row.token]]) {
    const client = createDeviceClient(source, id, fetcher); t.after(client.dispose);
    await client.api('/api/agents/status');
    assert.deepEqual(calls.at(-1), { url: address + '/api/v1/agents/status', token: `Bearer ${token}` });
    const before = calls.length;
    for (const target of ['https://other.tail-fixture.ts.net', id === 'home' ? row.baseUrl : b.location.origin, address + ':444']) await assert.rejects(client.fetch(target + '/api/agents/status', { headers: { Authorization: `Bearer ${token}` } }), /只能发给/);
    await assert.rejects(client.fetch(address.replace('://', '://user@') + '/api/agents/status', {}), /只能发给/);
    assert.equal(calls.length, before);
    const wrongConnection = createDeviceClient({ ...source, connection: () => ({ baseUrl: 'https://unlisted.tail-fixture.ts.net', token }) }, id, fetcher); t.after(wrongConnection.dispose);
    await assert.rejects(wrongConnection.api('/api/agents/status'), /not ready/); assert.equal(calls.length, before);
  }
});

test('remote 401 clears only that device, while home 401 clears the whole book', async t => {
  const b = setup(t), row = remoteRow(), other = remoteRow('https://other.tail-fixture.ts.net'); other.token = 'fixture-other'; saveRow(b, row); saveRow(b, other);
  const source = createWebDeviceSource(b, async url => url.endsWith('/healthz') ? health() : Response.json({ offers: [] })); t.after(source.dispose); await source.start(); await tick();
  const remote = createDeviceClient(source, row.id, async () => Response.json({}, { status: 401 })); t.after(remote.dispose);
  await assert.rejects(remote.api('/api/agents/status'));
  assert.equal(source.session().phase, 'connected'); assert.match(source.session().message, /Server 已经不认这台手机了/);
  assert.equal(source.connection('home').token, 'fixture-phone'); assert.equal(source.connection(other.id).token, other.token);
  assert.equal(b.localStorage.getItem(phoneDeviceKey(row.id)), null); assert.throws(() => source.connection(row.id));
  assert.deepEqual(JSON.parse(b.localStorage.getItem(phoneDeviceKey(other.id))), other);
  const reopened = createWebDeviceSource(b, async url => url.endsWith('/healthz') ? health() : Response.json({ offers: [] })); t.after(reopened.dispose);
  await reopened.start(); await tick();
  assert.deepEqual(reopened.devices().map(device => device.id), ['home', other.id]); assert.equal(reopened.connection(other.id).token, other.token); reopened.dispose();
  const home = createDeviceClient(source, 'home', async () => Response.json({}, { status: 401 })); t.after(home.dispose);
  await assert.rejects(home.api('/api/agents/status'));
  assert.equal(source.session().phase, 'welcome'); assert.equal(b.localStorage.getItem(phoneStorageKey), null); assert.equal(b.localStorage.getItem(phoneDeviceKey(other.id)), null);
  assert.deepEqual(source.devices().map(device => device.id), ['home']); assert.throws(() => source.connection(other.id));
});

test('offer connects once, persists before acknowledging and never sends home key to the remote pair endpoint', async t => {
  const b = setup(t), row = remoteRow(), offer = offerFor(row), calls = [];
  const source = createWebDeviceSource(b, offerFetcher(offer, calls)); t.after(source.dispose); await source.start(); await source.checkOffers();
  assert.equal(source.offers()[0].id, offer.id);
  const first = source.connectOffer(offer.id), again = source.connectOffer(offer.id); assert.equal(first, again); await first; await tick();
  assert.deepEqual(source.connection(row.id), { baseUrl: row.baseUrl, token: row.token });
  assert.equal(source.offers().length, 0); assert.ok(b.localStorage.getItem(phoneDeviceKey(row.id)));
  const pair = calls.filter(call => call.url.endsWith('/pair')); assert.equal(pair.length, 1);
  assert.equal(pair[0].url, row.baseUrl + '/api/v1/phone/pair');
  assert.equal(new Headers(pair[0].options.headers).has('Authorization'), false); assert.equal(pair[0].options.redirect, 'error');
  assert.equal(calls.find(call => call.options.method === 'DELETE').url, b.location.origin + '/api/v1/phone/offers/offer-one');
  assert.ok(calls.filter(call => call.url.startsWith(b.location.origin + '/api/v1/')).every(call => new Headers(call.options.headers).get('Authorization') === 'Bearer fixture-phone'));
});

for (const reason of ['expired', 'rejected', 'storage']) test(`unusable offer is removed and never published as connected: ${reason}`, async t => {
  const b = setup(t), row = remoteRow(), offer = offerFor(row), calls = []; if (reason === 'expired') offer.expiresAt = new Date(0).toISOString();
  const base = offerFetcher(offer, calls);
  const source = createWebDeviceSource(b, (url, options) => reason === 'rejected' && url.endsWith('/pair') ? Response.json({}, { status: 401 }) : base(url, options)); t.after(source.dispose);
  await source.start(); await source.checkOffers();
  if (reason === 'storage') { const set = b.localStorage.setItem; b.localStorage.setItem = (key, value) => { if (key.startsWith(phoneDevicePrefix)) throw new Error('quota'); set(key, value); }; }
  await source.connectOffer(offer.id);
  assert.equal(source.devices().length, 1); assert.equal(source.offers().length, 0); assert.equal(source.connection('home').token, 'fixture-phone');
  assert.match(source.session().message, reason === 'storage' ? /存不住/ : /这张卡用不了了，回电脑上再点一次/);
});

for (const target of ['home', 'saved']) test(`an offer pointing to ${target} is acknowledged without pairing again`, async t => {
  const b = setup(t), row = remoteRow(); saveRow(b, row); const offer = offerFor(row); if (target === 'home') offer.url = b.location.origin;
  const calls = [], source = createWebDeviceSource(b, offerFetcher(offer, calls)); t.after(source.dispose);
  await source.start(); await source.checkOffers(); assert.equal(source.offers().length, 0);
  assert.equal(calls.some(call => call.url.endsWith('/pair')), false); assert.equal(source.devices().length, 2);
});

test('background closes every device and foreground republishes each connection and reads offers', async t => {
  const b = setup(t), row = remoteRow(); saveRow(b, row); const calls = [];
  const source = createWebDeviceSource(b, async (url, options) => { calls.push(url); return url.endsWith('/healthz') ? health() : Response.json({ offers: [] }); }); t.after(source.dispose);
  await source.start(); await tick(); const client = createDeviceClient(source, row.id); t.after(client.dispose); await client.connection();
  b.document.visibilityState = 'hidden'; b.document.dispatchEvent(new Event('visibilitychange'));
  assert.ok(source.devices().every(device => device.state === 'offline')); await assert.rejects(client.connection());
  const before = calls.filter(url => url.endsWith('/offers')).length;
  b.document.visibilityState = 'visible'; b.document.dispatchEvent(new Event('visibilitychange')); await tick();
  assert.ok(source.devices().every(device => device.state === 'ready')); assert.equal((await client.connection()).token, row.token);
  assert.equal(calls.filter(url => url.endsWith('/offers')).length, before + 1);
});

for (const action of ['open', 'pair', 'home401', 'foreign', 'remote401']) for (const kind of ['legacy', 'zero', 'one', 'broken', 'denied']) {
  if (action === 'remote401' && kind !== 'one') continue;
  test(`storage matrix ${action} / ${kind}`, async t => {
    const b = setup(t), row = remoteRow(), target = remoteRow(kind === 'one' ? 'https://next.tail-fixture.ts.net' : row.baseUrl);
    if (kind === 'one') saveRow(b, row);
    if (kind === 'broken') b.localStorage.setItem(phoneDeviceKey(row.id), '{bad-json');
    const storage = b.localStorage, offer = offerFor(target);
    let denied = kind === 'denied' && action === 'open';
    Object.defineProperty(b, 'localStorage', { get() { if (denied) throw new Error('storage permission denied'); return storage; } });
    const source = createWebDeviceSource(b, async (url, options = {}) => {
      if (url.endsWith('/healthz')) return health();
      if (options.method === 'DELETE') return new Response(null, { status: 204 });
      if (url.endsWith('/api/v1/phone/offers')) return Response.json({ offers: action === 'pair' ? [offer] : [] });
      if (url.endsWith('/api/v1/phone/pair')) return Response.json({ token: target.token });
      throw new Error('unexpected route');
    }); t.after(source.dispose);
    await source.start(); await source.checkOffers();
    if (kind === 'denied' && action !== 'open') denied = true;
    if (action === 'open') {
      if (kind === 'denied') { assert.equal(source.session().phase, 'welcome'); assert.match(source.session().message, /允许网站存储/); }
      else { assert.equal(source.session().phase, 'connected'); assert.equal(source.connection('home').token, 'fixture-phone'); assert.equal(source.devices().length, kind === 'one' ? 2 : 1); }
    } else if (action === 'pair') {
      await source.connectOffer(offer.id);
      if (kind === 'denied') { assert.equal(source.devices().length, 1); assert.match(source.session().message, /存不住/); assert.equal(storage.getItem(phoneDeviceKey(target.id)), null); }
      else { assert.equal(source.devices().length, kind === 'one' ? 3 : 2); assert.deepEqual(JSON.parse(storage.getItem(phoneDeviceKey(target.id))), { ...target, name: offer.deviceName, residenceDevice: offer.residenceDevice }); assert.equal(source.connection(target.id).token, target.token); assert.equal(source.offers().length, 0); }
    } else if (action === 'home401') {
      const directIds = source.devices().filter(device => device.id !== 'home').map(device => device.id);
      source.unauthorized('home', 'fixture-phone');
      assert.equal(source.session().phase, 'welcome'); assert.deepEqual(source.devices().map(device => device.id), ['home']); assert.throws(() => source.connection('home'));
      for (const id of directIds) assert.throws(() => source.connection(id));
      if (kind !== 'denied') assert.equal(storage.length, 0);
    } else if (action === 'remote401') {
      source.unauthorized(row.id, row.token);
      assert.deepEqual(source.devices().map(device => device.id), ['home']); assert.equal(storage.getItem(phoneDeviceKey(row.id)), null); assert.equal(source.connection('home').token, 'fixture-phone');
    } else {
      const sent = [];
      for (const device of source.devices()) {
        const client = createDeviceClient(source, device.id, async (...args) => { sent.push(args); return Response.json({}); }); t.after(client.dispose);
        await assert.rejects(client.fetch('https://wrong.tail-fixture.ts.net/api/agents/status', { headers: { Authorization: `Bearer ${source.connection(device.id).token}` } }), /只能发给/);
      }
      assert.equal(sent.length, 0);
    }
  });
}

for (const failure of ['network', 'server']) test(`direct health ${failure} failure stays offline without removing its key`, async t => {
  const b = setup(t), row = remoteRow(); saveRow(b, row);
  const source = createWebDeviceSource(b, async url => {
    if (url === row.baseUrl + '/healthz') {
      if (failure === 'network') throw new Error('fixture disconnected');
      return Response.json({}, { status: 503 });
    }
    return url.endsWith('/healthz') ? health() : Response.json({ offers: [] });
  }); t.after(source.dispose);
  await source.start(); await tick();
  assert.deepEqual(source.devices().map(device => device.id), ['home', row.id]);
  assert.equal(source.devices().find(device => device.id === row.id).state, 'offline');
  assert.deepEqual(JSON.parse(b.localStorage.getItem(phoneDeviceKey(row.id))), row); assert.equal(source.connection(row.id).token, row.token);
});

test('a late 401 using the old direct key cannot remove a newly paired key', async t => {
  const b = setup(t), row = remoteRow(); saveRow(b, row);
  let offer, finish, begin;
  const started = new Promise(resolve => { begin = resolve; });
  const source = createWebDeviceSource(b, async (url, options = {}) => {
    if (url.endsWith('/healthz')) return health();
    if (options.method === 'DELETE') return new Response(null, { status: 204 });
    if (url.endsWith('/api/v1/phone/offers')) return Response.json({ offers: offer ? [offer] : [] });
    if (url.endsWith('/api/v1/phone/pair')) return Response.json({ token: 'fixture-new-direct' });
    throw new Error('unexpected route');
  }); t.after(source.dispose);
  await source.start(); await source.checkOffers();
  const client = createDeviceClient(source, row.id, async () => { begin(); return new Promise(resolve => { finish = resolve; }); }); t.after(client.dispose);
  const pending = client.api('/api/agents/status'); await started;
  source.unauthorized(row.id, row.token); offer = offerFor(row);
  await source.checkOffers(); await source.connectOffer(offer.id);
  assert.equal(source.connection(row.id).token, 'fixture-new-direct');
  finish(Response.json({}, { status: 401 })); await assert.rejects(pending, /已改变/);
  assert.equal(source.connection(row.id).token, 'fixture-new-direct'); assert.deepEqual(source.devices().map(device => device.id), ['home', row.id]);
  assert.equal(JSON.parse(b.localStorage.getItem(phoneDeviceKey(row.id))).token, 'fixture-new-direct');
});

const previewId = '0123456789abcdef0123456789abcdef';
const exitReply = url => url.endsWith('/healthz') ? health()
  : url.endsWith('/events') ? new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } })
  : url.endsWith('/preview') ? Response.json({ url: `/preview/${previewId}`, expiresAt: 'later' })
  : Response.json({ ok: true });

async function callEveryExit(client, sent) {
  const globalFetch = async url => { sent.push(url); return exitReply(url); };
  await client.api('/api/agents/status'); await client.api('/api/agents/status?scope=active');
  for (const [route, fetchImpl] of [['/api/agents/events', client.fetch], ['/api/group/events', client.fetch], ['/api/home-group/events', globalFetch]]) {
    const before = sent.length, stream = subscribeSSE({ route, getConnection: client.connection, fetchImpl, onEvent() {} });
    while (sent.length === before) await tick();
    stream.close();
  }
  await client.health();
  return client.fileService.preview('disk', 'page.html');
}

test('every phone exit sends /api/v1 with the query untouched, while /healthz and /preview keep their address', async t => {
  const b = setup(t), sent = [], origin = b.location.origin;
  const source = createWebDeviceSource(b, async url => url.endsWith('/healthz') ? health() : Response.json({ offers: [] })); t.after(source.dispose); await source.start(); await tick();
  const client = createDeviceClient(source, 'home', async url => { sent.push(url); return exitReply(url); }); t.after(client.dispose);
  const link = await callEveryExit(client, sent);
  assert.deepEqual(sent, ['/api/v1/agents/status', '/api/v1/agents/status?scope=active', '/api/v1/agents/events', '/api/v1/group/events', '/api/v1/home-group/events', '/healthz', '/api/v1/preview'].map(path => origin + path));
  assert.equal(link.url, `${origin}/preview/${previewId}`);
});

test('the desktop branch sends the same calls to unchanged addresses', async t => {
  const origin = 'http://127.0.0.1:42001', sent = [];
  const source = { devices: () => [{ id: 'A', kind: 'ssh', state: 'ready' }], localBridge: () => undefined, subscribe: () => () => {}, connection: async () => ({ baseUrl: origin, token: 'fixture-A' }) };
  const client = createDeviceClient(source, 'A', async url => { sent.push(url); return exitReply(url); }); t.after(client.dispose);
  const link = await callEveryExit(client, sent);
  assert.deepEqual(sent, ['/api/agents/status', '/api/agents/status?scope=active', '/api/agents/events', '/api/group/events', '/api/home-group/events', '/healthz', '/api/preview'].map(path => origin + path));
  assert.equal(link.url, `${origin}/preview/${previewId}`);
});

test('a direct device whose /healthz lacks v1 says it needs an update and gets no more /api requests until it speaks v1', async t => {
  const b = setup(t), row = remoteRow(); saveRow(b, row); let versions;
  const source = createWebDeviceSource(b, async url => url === row.baseUrl + '/healthz' ? Response.json({ capabilities: [], ...(versions ? { apiVersions: versions } : {}) }) : url.endsWith('/healthz') ? health() : Response.json({ offers: [] }));
  t.after(source.dispose); await source.start(); await tick();
  const sent = [], client = createDeviceClient(source, row.id, async url => { sent.push(url); return Response.json({ ok: true }); }); t.after(client.dispose);
  const remote = () => source.devices().find(device => device.id === row.id);
  assert.equal(remote().state, 'offline'); assert.equal(remote().detail, outdatedDeviceDetail);
  await assert.rejects(client.api('/api/agents/status'));
  source.retry(row.id); assert.equal(remote().state, 'offline'); await tick();
  await assert.rejects(client.api('/api/agents/status')); assert.deepEqual(sent, []);
  versions = ['v1']; source.retry(row.id); await tick();
  assert.equal(remote().state, 'ready'); assert.equal('detail' in remote(), false);
  assert.deepEqual(await client.api('/api/agents/status'), { ok: true }); assert.deepEqual(sent, [row.baseUrl + '/api/v1/agents/status']);
});

test('pairing a device without v1 says it needs an update and never sends the pair request', async t => {
  const b = setup(t), row = remoteRow(), offer = offerFor(row), calls = [], base = offerFetcher(offer, calls);
  const source = createWebDeviceSource(b, (url, options) => url === row.baseUrl + '/healthz' ? Response.json({ capabilities: [] }) : base(url, options)); t.after(source.dispose);
  await source.start(); await source.checkOffers(); await source.connectOffer(offer.id);
  assert.equal(calls.some(call => call.url.startsWith(row.baseUrl)), false);
  assert.equal(source.session().message, `连不上${row.name}，${outdatedDeviceDetail}`);
  assert.deepEqual(source.devices().map(device => device.id), ['home']); assert.equal(b.localStorage.getItem(phoneDeviceKey(row.id)), null);
});
