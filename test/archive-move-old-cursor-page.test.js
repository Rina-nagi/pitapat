'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, insert, backfill, localRows, backups, homeRows, historyPages } = require('./archive-move-fixture.cjs');

for (const phase of ['未搬对照', '导入未挪', '已挪']) test(`先取到首页游标再搬：${phase}`, async t => {
  const h = await connected(t);
  const ts = '2026-11-01T00:00:00.000Z';
  insert(h.peer, 'member-window', 'user', '前一条原话', {}, ts);
  insert(h.peer, 'member-window', 'user', '后一条原话', {}, ts);
  backfill(h.peer);
  const url = '/api/agent/member-window/history?limit=1';
  assert.equal(homeRows(h.home).length, 0);
  assert.equal(localRows(h.peer).length, 2);
  const first = await h.peer.request('GET', url);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.messages.map(row => row.content), ['后一条原话']);
  const before = first.body.older;
  assert.equal(typeof before, 'string');
  if (phase === '导入未挪') {
    const exported = await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 });
    assert.equal(exported.status, 200);
    const { device, rows } = exported.body;
    const imported = await h.home.request('POST', '/api/archive-move/import', { device, rows });
    assert.equal(imported.status, 200);
    assert.deepEqual(imported.body, { imported: 2, duplicate: 0 });
  } else if (phase === '已挪') {
    await h.move.run();
    assert.equal(h.selection.moveProgress('local').status, 'done');
  }
  const counts = [homeRows(h.home).length, localRows(h.peer).length, backups(h.peer).length];
  assert.deepEqual(counts, phase === '未搬对照' ? [0, 2, 0] : phase === '导入未挪' ? [2, 2, 0] : [2, 0, 2]);
  const second = await h.peer.request('GET', `${url}&before=${encodeURIComponent(before)}`);
  console.log('AUDIT_PAGES ' + JSON.stringify({ phase, counts, first: first.body.messages.map(row => row.content), cursor: JSON.parse(Buffer.from(before, 'base64url')), secondStatus: second.status, second: second.body.messages?.map(row => row.content) ?? second.body.error, end: second.body.older }));
  assert.equal(second.status, 200);
  assert.deepEqual(second.body.messages.map(row => row.content), ['前一条原话']);
  assert.equal(second.body.older, null);
  assert.notEqual(first.body.messages[0].id, second.body.messages[0].id);
});

for (const phase of ['未搬', '导入未挪', '已挪']) test(`same-time originals survive an existing home cursor: ${phase}`, async t => {
  const h = await connected(t), ts = '2026-11-01T00:00:01.000Z';
  insert(h.home, 'home-window', 'user', '家原生较早', {}, '2026-11-01T00:00:00.000Z');
  insert(h.home, 'home-window', 'user', '家原生同毫秒', {}, ts);
  insert(h.peer, 'member-window', 'user', '本机前一条', {}, ts);
  insert(h.peer, 'member-window', 'user', '本机后一条', {}, ts);
  backfill(h.peer);
  const first = await h.peer.request('GET', '/api/agent/member-window/history?limit=1');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.messages.map(row => row.content), ['家原生同毫秒']);
  const home = JSON.parse(Buffer.from(first.body.older, 'base64url')).h;
  assert.ok(home?.b || home?.s);
  if (phase === '导入未挪') {
    const saved = await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 });
    assert.equal(saved.status, 200);
    const { device, rows } = saved.body;
    const copied = await h.home.request('POST', '/api/archive-move/import', { device, rows });
    assert.equal(copied.status, 200);
    assert.deepEqual(copied.body, { imported: 2, duplicate: 0 });
  } else if (phase === '已挪') {
    await h.move.run();
    assert.equal(h.selection.moveProgress('local').status, 'done');
  }
  assert.deepEqual([homeRows(h.home).length, localRows(h.peer).length, backups(h.peer).length],
    phase === '未搬' ? [2, 2, 0] : phase === '导入未挪' ? [4, 2, 0] : [4, 0, 2]);
  const pages = await historyPages(h, 1, first.body.older, []);
  assert.deepEqual(pages.map(page => page.contents), [['本机后一条'], ['本机前一条'], ['家原生较早']]);
});
