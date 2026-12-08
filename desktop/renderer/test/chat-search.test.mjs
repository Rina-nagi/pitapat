import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeHits } from '../src/chatSearchMerge.js';
import { createChatSearch, searchRoute } from '../src/chatSearchReader.js';
import { matchWindows } from '../src/windowDirectory.js';

const at = minute => `2026-12-0${1 + Math.floor(minute / 1440)}T${String(Math.floor(minute / 60) % 24).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}:00.000Z`;

function backend(rows, { fail } = {}) {
  const calls = [];
  const api = async (route, { signal } = {}) => {
    const url = new URL(route, 'http://device');
    calls.push(Object.fromEntries(url.searchParams));
    if (fail) throw fail();
    const before = url.searchParams.get('before');
    const start = before === null ? 0 : rows.findIndex(row => String(row.id) === before) + 1;
    const hits = rows.slice(start, start + 20).map(row => ({ ...row, cursor: String(row.id) }));
    return { hits, more: start + 20 < rows.length, total: before === null ? rows.length : null, indexing: false, signal };
  };
  return { api, calls };
}

function harness(boxes) {
  const devices = Object.keys(boxes).map(id => ({ id, name: id, state: 'ready' }));
  const clients = new Map(Object.entries(boxes).map(([id, box]) => [id, { api: box.api, revision: () => 0 }]));
  const search = createChatSearch({ devices: () => devices, clientOf: id => clients.get(id) });
  return { search, devices, clients };
}

const descending = (prefix, count, step, offset = 0) => Array.from({ length: count }, (_, index) => ({ id: index + 1, ts: at(10000 - offset - index * step), text: `${prefix}${index + 1}` }));
const order = snapshot => snapshot.hits.map(hit => `${hit.deviceId}:${hit.id}`);

test('two devices interleave by parsed time, not text; a device keeps its own order; equal moments keep device order', () => {
  const lanes = [
    { deviceId: 'mac', status: 'ok', more: false, hits: [{ id: 3, ts: '2026-12-03T17:00:00+08:00' }, { id: 2, ts: '2026-12-03T08:00:00.000Z' }, { id: 9, ts: 'not a time' }] },
    { deviceId: 'win', status: 'ok', more: false, hits: [{ id: 7, ts: '2026-12-03T09:30:00.000Z' }, { id: 6, ts: '2026-12-03T08:30:00.000Z' }] },
  ];
  const merged = mergeHits(lanes, { limit: 20 });
  assert.deepEqual(merged.hits.map(hit => `${hit.deviceId}:${hit.id}`), ['win:7', 'mac:3', 'win:6', 'mac:2', 'mac:9']);
  assert.equal(merged.end, true);
  const tie = mergeHits([
    { deviceId: 'a', status: 'ok', more: false, hits: [{ id: 1, ts: '2026-12-03T09:00:00.000Z' }] },
    { deviceId: 'b', status: 'ok', more: false, hits: [{ id: 1, ts: '2026-12-03T09:00:00.000Z' }] },
  ], { limit: 20 });
  assert.deepEqual(tie.hits.map(hit => hit.deviceId), ['a', 'b']);
});

test('a device whose fetched hits run out while it has more blocks the merge instead of letting older hits from others jump ahead', () => {
  const merged = mergeHits([
    { deviceId: 'a', status: 'ok', more: true, hits: [{ id: 1, ts: at(100) }] },
    { deviceId: 'b', status: 'ok', more: false, hits: [{ id: 1, ts: at(90) }, { id: 2, ts: at(10) }] },
  ], { limit: 20 });
  assert.deepEqual(merged.hits.map(hit => `${hit.deviceId}:${hit.id}`), ['a:1']);
  assert.deepEqual(merged.waiting, ['a']);
  assert.equal(merged.end, false);
});

test('three pages across two devices come out without repeats or gaps, newest first, and the total adds both first pages', async t => {
  const mac = backend(descending('m', 33, 2));
  const win = backend(descending('w', 31, 2, 1));
  const { search } = harness({ mac, win });
  t.after(search.dispose);
  await search.search(' 猫猫 ');
  assert.equal(search.snapshot(), search.snapshot(), '没变时 snapshot 是同一个对象，不然 useSyncExternalStore 会一直重画');
  assert.equal(search.snapshot().query, '猫猫');
  assert.equal(search.snapshot().hits.length, 20);
  assert.equal(search.snapshot().total, 64);
  await search.more();
  await search.more();
  const seen = order(search.snapshot());
  assert.equal(seen.length, 60);
  assert.equal(new Set(seen).size, 60);
  const times = search.snapshot().hits.map(hit => Date.parse(hit.ts));
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
  await search.more();
  assert.equal(search.snapshot().hits.length, 64);
  assert.equal(search.snapshot().end, true);
  assert.deepEqual(mac.calls.map(call => call.before ?? null), [null, '20']);
  assert.deepEqual(win.calls.map(call => call.before ?? null), [null, '20']);
});

test('only one device narrows the list and the total without asking again; switching back restores the merge', async t => {
  const mac = backend(descending('m', 5, 2));
  const win = backend(descending('w', 3, 2, 1));
  const { search } = harness({ mac, win });
  t.after(search.dispose);
  await search.search('猫');
  search.only('win');
  assert.deepEqual(order(search.snapshot()), ['win:1', 'win:2', 'win:3']);
  assert.equal(search.snapshot().total, 3);
  search.only(null);
  assert.equal(search.snapshot().hits.length, 8);
  assert.equal(mac.calls.length + win.calls.length, 2);
});

test('an offline device, an old backend, a search that cannot run and one still indexing each keep their own reason', async t => {
  const ok = backend(descending('a', 2, 1));
  const outdated = backend([], { fail: () => Object.assign(new Error('Not found'), { status: 404 }) });
  const unavailable = backend([], { fail: () => Object.assign(new Error('search_unavailable'), { status: 503 }) });
  const broken = backend([], { fail: () => new Error('fetch failed') });
  const indexing = { api: async (...args) => ({ ...(await backend(descending('i', 1, 1)).api(...args)), indexing: true }) };
  const { search, devices } = harness({ ok, outdated, unavailable, broken, indexing, away: backend([]) });
  devices.find(device => device.id === 'away').state = 'connecting';
  t.after(search.dispose);
  await search.search('猫');
  const status = Object.fromEntries(search.snapshot().lanes.map(lane => [lane.deviceId, lane.indexing ? 'indexing' : lane.status]));
  assert.deepEqual(status, { ok: 'ok', outdated: 'outdated', unavailable: 'unavailable', broken: 'failed', indexing: 'indexing', away: 'offline' });
  assert.equal(search.snapshot().total, 3);
  assert.deepEqual(order(search.snapshot()), ['ok:1', 'indexing:1', 'ok:2']);
});

test('a device that drops in the middle of paging keeps the hits already shown and stops at its gap until a retry', async t => {
  const rows = descending('m', 30, 2);
  let down = false;
  const flaky = { api: async (route, options) => { if (down) throw new Error('fetch failed'); return backend(rows).api(route, options); } };
  const win = backend(descending('w', 30, 2, 1));
  const { search } = harness({ mac: flaky, win });
  t.after(search.dispose);
  await search.search('猫');
  down = true;
  await search.more();
  const stuck = search.snapshot();
  assert.equal(stuck.lanes.find(lane => lane.deviceId === 'mac').pageFailed, true);
  assert.ok(stuck.hits.length >= 20);
  assert.deepEqual(stuck.hits.slice(0, 20).map(hit => hit.id), search.snapshot().hits.slice(0, 20).map(hit => hit.id));
  down = false;
  await search.more();
  assert.equal(search.snapshot().hits.length, 40);
  assert.equal(new Set(order(search.snapshot())).size, 40);
});

test('a device that goes offline before its next page keeps its hits and cursor, marks the gap and pages on from there once back', async t => {
  const mac = backend(descending('m', 30, 2));
  const { search, devices } = harness({ mac, win: backend(descending('w', 30, 2, 1)) });
  t.after(search.dispose);
  await search.search('猫');
  const shown = order(search.snapshot());
  const macHits = search.snapshot().lanes.find(lane => lane.deviceId === 'mac').hits.length;
  devices[0].state = 'offline';
  await search.more();
  const stuck = search.snapshot();
  const lane = stuck.lanes.find(item => item.deviceId === 'mac');
  assert.equal(lane.status, 'ok');
  assert.equal(lane.pageFailed, true);
  assert.equal(lane.hits.length, macHits);
  assert.equal(stuck.shown, 20);
  assert.deepEqual(order(stuck), shown);
  devices[0].state = 'ready';
  await search.more();
  assert.equal(mac.calls.at(-1).before, String(macHits));
  assert.equal(search.snapshot().hits.length, 40);
  assert.equal(new Set(order(search.snapshot())).size, 40);
});

test('the request names the query, the scope and the cursor and nothing else', () => {
  assert.equal(searchRoute('a&b', { window: 'dm 1' }, 'c1'), '/api/messages/search?q=a%26b&window=dm+1&before=c1');
  assert.equal(searchRoute('x', { group: true }, null), '/api/messages/search?q=x&group=1');
  assert.equal(searchRoute('x', { meeting: 'm-1' }, null), '/api/messages/search?q=x&meeting=m-1');
});

function gate() {
  const pending = [];
  const api = (route, { signal } = {}) => new Promise((resolve, reject) => {
    pending.push({ route, resolve, reject });
    signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  return { api, pending };
}
const page = (prefix, count = 1) => ({ hits: descending(prefix, count, 1).map(row => ({ ...row, cursor: String(row.id) })), more: false, total: count, indexing: false });

test('late replies: a changed query, a device coming online and a reconnect each drop the reply still on the way, with its total and device notes', async t => {
  const box = gate();
  const devices = [{ id: 'mac', name: 'mac', state: 'ready' }];
  let revision = 0;
  const search = createChatSearch({ devices: () => devices, clientOf: () => ({ api: box.api, revision: () => revision }) });
  t.after(search.dispose);
  const cases = [
    ['query changed', () => search.search('新词')],
    ['device online', () => { devices.push({ id: 'win', name: 'win', state: 'ready' }); search.devicesChanged(); }],
    ['device offline', () => { devices.splice(1); search.devicesChanged(); }],
    ['connection replaced', () => { revision += 1; search.devicesChanged(); }],
  ];
  let word = 0;
  for (const [name, change] of cases) {
    box.pending.length = 0;
    void search.search(`旧词${word++}`);
    const old = box.pending[0];
    change();
    old.resolve(page('old', 7));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(search.snapshot().hits.some(hit => hit.text.startsWith('old')), false, name);
    assert.notEqual(search.snapshot().total, 7, name);
    for (const fresh of box.pending.slice(1)) fresh.resolve(page('new'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(search.snapshot().hits.every(hit => hit.text.startsWith('new')), true, name);
  }
});

test('late replies: switching the device filter away and back while the next page is on the way drops that page', async t => {
  const box = gate();
  const search = createChatSearch({ devices: () => [{ id: 'mac', name: 'mac', state: 'ready' }, { id: 'win', name: 'win', state: 'ready' }], clientOf: () => ({ api: box.api, revision: () => 0 }) });
  t.after(search.dispose);
  const first = search.search('猫');
  box.pending[0].resolve({ ...page('m', 20), more: true, total: 40, indexing: true });
  box.pending[1].resolve({ ...page('w', 20), more: false, total: 20 });
  await first;
  search.only('mac');
  void search.more();
  search.only('win');
  search.only('mac');
  box.pending[2].resolve({ hits: descending('m', 40, 1).slice(20).map(row => ({ ...row, cursor: String(row.id) })), more: false, total: null, indexing: false });
  await new Promise(resolve => setImmediate(resolve));
  const mac = search.snapshot().lanes.find(lane => lane.deviceId === 'mac');
  assert.equal(search.snapshot().shown, 20);
  assert.equal(mac.hits.length, 20);
  assert.equal(mac.indexing, true);
});

test('clearing the box and typing the same words again asks every device afresh', async t => {
  let calls = 0, count = 1;
  const search = createChatSearch({ devices: () => [{ id: 'mac', name: 'mac', state: 'ready' }, { id: 'win', name: 'win', state: 'ready' }],
    clientOf: () => ({ revision: () => 0, api: async () => { calls += 1; return { ...page('h', count), more: false, total: count, indexing: count === 1 }; } }) });
  t.after(search.dispose);
  await search.search('猫');
  count = 0;
  await search.search('');
  await search.search('猫');
  assert.equal(calls, 4);
  assert.equal(search.snapshot().total, 0);
  assert.equal(search.snapshot().lanes.some(lane => lane.indexing), false);
});

test('unknown total with one hit stays unknown, can page, and does not hide the other device count', async t => {
  const rows = descending('unknown', 2, 1);
  const unknown = { api: async route => {
    const continued = new URL(route, 'http://device').searchParams.has('before');
    return { hits: [{ ...rows[continued ? 1 : 0], cursor: continued ? 'second' : 'first' }],
      more: !continued, total: null, indexing: false };
  } };
  const { search } = harness({ unknown, known: backend(descending('known', 1, 1)) });
  t.after(search.dispose);
  await search.search('猫');
  assert.equal(search.snapshot().total, null);
  search.only('unknown');
  assert.equal(search.snapshot().hits.length, 1);
  assert.equal(search.snapshot().end, false);
  assert.equal(search.snapshot().total, null);
  await search.more();
  assert.equal(search.snapshot().hits.length, 2);
  assert.equal(search.snapshot().end, true);
  assert.equal(search.snapshot().total, null);
  search.only('known');
  assert.equal(search.snapshot().total, 1);
  search.only(null);
  assert.equal(search.snapshot().total, null);
});

test('only one device also narrows the window names to that device', () => {
  const devices = [{ id: 'a', name: 'A', state: 'ready' }, { id: 'b', name: 'B', state: 'ready' }];
  const entry = { id: 'w', name: '前端', avatar: null, side: false, collected: false, workspace: 'ws' };
  const byDevice = new Map([['a', { windows: [entry] }], ['b', { windows: [entry] }]]);
  assert.deepEqual(matchWindows(byDevice, devices, '前端', null).map(item => item.deviceId), ['a', 'b']);
  assert.deepEqual(matchWindows(byDevice, devices, '前端', 'b').map(item => item.deviceId), ['b']);
});
