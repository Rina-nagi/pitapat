'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, insert, backfill } = require('./archive-move-fixture.cjs');

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const sourceUrl = value => '/api/agent/home-window/history?limit=2&before=' + encodeURIComponent(encode(value));

test('home source pages seek original ids while ordinary history retains its response', async t => {
  const h = await connected(t), ts = '2026-11-01T00:00:00.000Z';
  for (let i = 0; i < 20; i++) insert(h.home, 'home-window', 'user', `native-${i}`, {}, ts);
  for (let i = 0; i < 3; i++) insert(h.peer, 'member-window', 'user', `original-${i}`, {}, ts);
  backfill(h.peer);
  const exported = await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 });
  assert.equal(exported.status, 200);
  const { device, rows } = exported.body;
  const copied = await h.home.request('POST', '/api/archive-move/import', { device, rows: [...rows].reverse() });
  assert.equal(copied.status, 200);
  assert.deepEqual(copied.body, { imported: 3, duplicate: 0 });
  const scope = { v: 4, c: 'dm-home-window', d: device, w: 'member-window', b: null, x: 0, n: null, q: 'source' };
  const first = await h.home.request('GET', sourceUrl(scope));
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.messages.map(row => [row.content, row.sourceId]), [['original-1', 2], ['original-2', 3]]);
  assert.ok(first.body.messages[0].id > first.body.messages[1].id);
  const second = await h.home.request('GET', '/api/agent/home-window/history?limit=2&before=' + encodeURIComponent(first.body.older));
  assert.equal(second.status, 200);
  assert.deepEqual(second.body.messages.map(row => [row.content, row.sourceId]), [['original-0', 1]]);
  assert.equal(second.body.older, null);
  const ordinary = await h.home.request('GET', '/api/agent/home-window/history?limit=2');
  assert.equal(ordinary.status, 200);
  assert.deepEqual(ordinary.body.messages.map(row => row.content), ['original-1', 'original-0']);
  assert.ok(first.body.messages.every(row => Object.hasOwn(row, 'sourceId')));
  assert.deepEqual(ordinary.body.messages.map(row => row.sourceId), [2, 1]);
  for (const invalid of [{ ...scope, extra: true }, { ...scope, c: 'dm-other-window' },
    { ...scope, d: 'another-device' }, { ...scope, b: { ts, id: 2, homeId: 1, extra: true } }]) {
    assert.equal((await h.home.request('GET', sourceUrl(invalid))).status, 400);
  }
});

for (const kind of ['native', 'source']) test(`home ${kind} pages use the same forward seek across equal timestamps and finish without an extra cursor`, async t => {
  const h = await connected(t);
  for (let i = 0; i < 24; i++) {
    const ts = i >= 12 ? '2026-11-01T00:00:01.000Z' : '2026-11-01T00:00:00.000Z';
    insert(h.home, 'home-window', 'user', `native-${i}`, {}, ts);
    insert(h.peer, 'member-window', 'user', `original-${i}`, {}, ts);
  }
  backfill(h.peer);
  const exported = (await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 })).body;
  assert.deepEqual((await h.home.request('POST', '/api/archive-move/import',
    { device: exported.device, rows: [...exported.rows].reverse() })).body, { imported: 24, duplicate: 0 });
  const scope = { v: 4, c: 'dm-home-window', d: exported.device, w: 'member-window', b: null,
    x: 0, n: null, q: kind, r: 'after' };
  const route = '/api/agent/home-window/history?limit=7&after=';
  const prefix = kind === 'native' ? 'native' : 'original';
  const expected = Array.from({ length: 24 }, (_, index) => `${prefix}-${index}`);
  let cursor = encode(scope), last;
  for (let index = 0; index < 4; index++) {
    const page = await h.home.request('GET', route + encodeURIComponent(cursor));
    assert.equal(page.status, 200, page.text);
    assert.deepEqual(page.body.messages.map(row => row.content), expected.slice(index * 7, (index + 1) * 7));
    if (index < 3) assert.ok(page.body.newer);
    else assert.equal(page.body.newer, null);
    cursor = page.body.newer;
    last = page.body.messages.at(-1);
  }
  const empty = await h.home.request('GET', route + encodeURIComponent(encode({ ...scope,
    b: kind === 'native' ? { ts: last.ts, id: last.id }
      : { ts: last.ts, id: last.sourceId, homeId: last.id },
  })));
  assert.equal(empty.status, 200, empty.text);
  assert.deepEqual(empty.body.messages, []);
  assert.equal(empty.body.newer, null);
  if (kind === 'native') {
    const fromLocal = await h.home.request('GET', route + encodeURIComponent(encode({ ...scope,
      b: { ts: '2026-11-01T00:00:01.000Z', id: 0 },
    })));
    assert.equal(fromLocal.status, 200, fromLocal.text);
    assert.deepEqual(fromLocal.body.messages.map(row => row.content), expected.slice(12, 19));
  }
  for (const invalid of [{ ...scope, r: 'sideways' }, { ...scope, r: 'before' }, { ...scope, extra: true }])
    assert.equal((await h.home.request('GET', route + encodeURIComponent(encode(invalid)))).status, 400);
});
