'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, insert, backfill, backups, historyPages } = require('./archive-move-fixture.cjs');

for (const imported of [false, true]) test(`exhausted home rows stay consumed; imported=${imported}`, async t => {
  const h = await connected(t);
  insert(h.peer, 'member-window', 'system', 'local-older', {}, '2026-11-01T00:00:00.000Z');
  insert(h.peer, 'member-window', 'system', 'local-newer', {}, '2026-11-01T00:00:02.000Z');
  insert(imported ? h.peer : h.home, imported ? 'member-window' : 'home-window',
    'user', 'home-already-shown', {}, '2026-11-01T00:00:01.000Z');
  backfill(h.peer);
  if (imported) {
    const exported = await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 });
    const { device, rows } = exported.body;
    assert.deepEqual((await h.home.request('POST', '/api/archive-move/import', { device, rows })).body,
      { imported: 1, duplicate: 0 });
  }
  const first = await h.peer.request('GET', '/api/agent/member-window/history?limit=2');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.messages.map(row => row.content), ['home-already-shown', 'local-newer']);
  const second = await h.peer.request('GET', `/api/agent/member-window/history?limit=2&before=${first.body.older}`);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body.messages.map(row => row.content), ['local-older']);
  assert.equal(second.body.older, null);
});

test('resumed originals retain their boundary across home pages without replaying native history', async t => {
  const h = await connected(t), ts = '2026-11-01T00:00:00.000Z';
  for (const content of ['older-original', 'middle-original', 'newer-original'])
    insert(h.peer, 'member-window', 'user', content, {}, ts);
  insert(h.home, 'home-window', 'user', 'native-already-shown', {}, ts);
  backfill(h.peer);
  const first = await h.peer.request('GET', '/api/agent/member-window/history?limit=2');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.messages.map(row => row.content), ['newer-original', 'native-already-shown']);
  await h.move.run();
  const messages = [];
  let before = first.body.older;
  for (let i = 0; before && i < 10; i++) {
    const page = await h.peer.request('GET', `/api/agent/member-window/history?limit=1&before=${before}`);
    assert.equal(page.status, 200);
    messages.unshift(...page.body.messages);
    if (i === 0) {
      const cursor = JSON.parse(Buffer.from(page.body.older, 'base64url'));
      assert.equal(cursor.l.c, 'dm-member-window');
      assert.equal(cursor.l.id, 2);
      assert.equal(cursor.l.ts, ts);
      assert.equal(cursor.a.x, 0);
      assert.equal(cursor.a.o, true);
      cursor.h = { b: null, s: null, r: { id: 3, ts } };
      const compatible = Buffer.from(JSON.stringify(cursor)).toString('base64url');
      const legacy = await h.peer.request('GET', `/api/agent/member-window/history?before=${compatible}`);
      assert.equal(legacy.status, 200);
      assert.deepEqual(legacy.body.messages.map(row => row.content), ['older-original']);
      assert.equal(legacy.body.older, null);
      cursor.h.r.extra = true;
      const invalid = Buffer.from(JSON.stringify(cursor)).toString('base64url');
      assert.equal((await h.peer.request('GET', `/api/agent/member-window/history?before=${invalid}`)).status, 400);
    }
    before = page.body.older;
  }
  assert.equal(before, null);
  assert.deepEqual(messages.map(row => row.content), ['older-original', 'middle-original']);
});

test('home anchors use home ids even when imported originals carry smaller source ids', async t => {
  const h = await connected(t), ts = '2026-11-01T00:00:01.000Z';
  for (let i = 0; i < 3; i++) insert(h.home, 'home-window', 'user', `native-${i}`, {}, ts);
  insert(h.peer, 'member-window', 'user', 'moved-original', {}, ts);
  insert(h.peer, 'member-window', 'system', 'local-newer', {}, '2026-11-01T00:00:02.000Z');
  insert(h.peer, 'member-window', 'system', 'local-older', {}, '2026-11-01T00:00:00.000Z');
  backfill(h.peer);
  await h.move.run();
  assert.equal(h.selection.moveProgress('local').status, 'done');
  assert.equal(backups(h.peer).length, 1);
  const first = await h.peer.request('GET', '/api/agent/member-window/history?limit=2');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.messages.map(row => row.content), ['moved-original', 'local-newer']);
  const copied = first.body.messages[0], before = JSON.parse(Buffer.from(first.body.older, 'base64url'));
  assert.equal(copied.sourceId, 1);
  assert.equal(before.h.s.id, 4);
  const second = await h.peer.request('GET', '/api/agent/member-window/history?limit=2&before='
    + encodeURIComponent(first.body.older));
  assert.equal(second.status, 200);
  const tail = await historyPages(h, 2, second.body.older, []);
  assert.deepEqual([...tail].reverse().flatMap(page => page.contents).concat(second.body.messages.map(row => row.content)),
    ['local-older', 'native-0', 'native-1', 'native-2']);
});
