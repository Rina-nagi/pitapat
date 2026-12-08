'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { connected, insert, backfill, homeRows, localRows, backups } = require('./archive-move-fixture.cjs');
const endpoint = '/api/agent/member-window/history?limit=2';
const ts = n => `2026-11-01T00:00:0${n}.000Z`;
for (const phase of ['未搬', '导入未挪', '已挪']) test(`mixed first-page originals stay consumed after import: ${phase}`, async t => {
  const h = await connected(t);
  insert(h.home, 'home-window', 'user', 'H0', {}, ts(0));
  insert(h.peer, 'member-window', 'user', 'L1', {}, ts(1));
  insert(h.home, 'home-window', 'user', 'H2', {}, ts(2));
  backfill(h.peer);
  const first = await h.peer.request('GET', endpoint);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.messages.map(row => row.content), ['L1', 'H2']);
  assert.equal(typeof first.body.older, 'string');
  const before = JSON.parse(Buffer.from(first.body.older, 'base64url'));
  assert.ok(before.h?.s);
  if (phase === '导入未挪') {
    const exported = await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 });
    assert.equal(exported.status, 200);
    const { device, rows } = exported.body;
    assert.equal(rows.length, 1);
    const imported = await h.home.request('POST', '/api/archive-move/import', { device, rows });
    assert.equal(imported.status, 200);
    assert.deepEqual(imported.body, { imported: 1, duplicate: 0 });
  } else if (phase === '已挪') {
    await h.move.run();
    assert.equal(h.selection.moveProgress('local').status, 'done');
  }
  const counts = [homeRows(h.home).length, localRows(h.peer).length, backups(h.peer).length];
  assert.deepEqual(counts, phase === '未搬' ? [2, 1, 0] : phase === '导入未挪' ? [3, 1, 0] : [3, 0, 1]);
  const calls = [];
  const bridge = h.peer.ctx.homeBridge;
  const send = bridge.requestData.bind(bridge);
  bridge.requestData = (method, route, ...args) => {
    const query = new URL(route, 'http://fixture.invalid').searchParams;
    const opaque = query.get('before');
    calls.push({ method, path: route.split('?')[0], beforeVersion: opaque && JSON.parse(Buffer.from(opaque, 'base64url')).v });
    return send(method, route, ...args);
  };
  const pages = [];
  let cursor = first.body.older;
  for (let i = 0; cursor && i < 6; i++) {
    const page = await h.peer.request('GET', `${endpoint}&before=${encodeURIComponent(cursor)}`);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    pages.push(page.body.messages.map(row => ({ id: row.id, content: row.content })));
    cursor = page.body.older;
  }
  console.log('AUDIT', JSON.stringify({ phase, first: first.body.messages.map(({ id, content }) => ({ id, content })), before, counts, pages, calls, terminal: cursor === null }));
  assert.equal(cursor, null);
  assert.deepEqual(pages.map(page => page.map(row => row.content)), [['H0']]);
});
