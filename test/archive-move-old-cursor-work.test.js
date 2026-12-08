'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, insert, backfill, homeRows, localRows, backups, historyPages } = require('./archive-move-fixture.cjs');

function recordHistoryRequests(h) {
  const bridge = h.peer.ctx.homeBridge;
  const request = bridge.requestData.bind(bridge);
  const calls = [];
  bridge.requestData = (method, route, ...args) => {
    calls.push({ method, route });
    return request(method, route, ...args);
  };
  return calls;
}

function nativeHistory(h, count) {
  for (let i = 0; i < count; i++) {
    insert(h.home, 'home-window', 'user', `native-${i}`, {},
      `2026-11-02T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`);
  }
}

for (const count of [20, 100]) test(`unmoved pages stop calling home after native history ends: ${count}`, async t => {
  const h = await connected(t);
  for (let i = 0; i < 20; i++) insert(h.peer, 'member-window', 'system', `local-${i}`, {},
    `2026-11-01T00:00:${String(i).padStart(2, '0')}.000Z`);
  nativeHistory(h, count);
  backfill(h.peer);
  const calls = recordHistoryRequests(h);
  const pages = await historyPages(h, 5, null, calls);
  assert.ok(pages.slice(0, count / 5).every(page => page.calls > 0));
  assert.equal(pages.flatMap(page => page.contents).length, count + 20);
  assert.equal(new Set(pages.flatMap(page => page.contents)).size, count + 20);
  assert.deepEqual(pages.slice(count / 5).map(page => page.calls), [0, 0, 0, 0]);
});

async function exhaustedCursor(h) {
  let before = null;
  for (let i = 0; i < 100; i++) {
    const page = await h.peer.request('GET', '/api/agent/member-window/history?limit=5'
      + (before ? `&before=${encodeURIComponent(before)}` : ''));
    assert.equal(page.status, 200);
    before = page.body.older;
    if (page.body.messages.some(row => row.content.startsWith('local-'))) {
      assert.deepEqual(page.body.messages.map(row => row.content),
        ['local-8', 'local-9', 'local-10', 'local-11', 'local-12']);
      const { c, id, ts } = JSON.parse(Buffer.from(before, 'base64url')).l;
      return Buffer.from(JSON.stringify({ v: 3, h: null, l: { c, id, ts } })).toString('base64url');
    }
  }
  assert.fail('native history did not reach the first local page');
}

test('old cursors restore originals with page work independent of native history size', async t => {
  const observations = [];
  for (const count of [20, 100]) {
    const h = await connected(t);
    for (let i = 0; i < 13; i++) insert(h.peer, 'member-window', 'user', `local-${i}`, {},
      `2026-11-01T00:00:${String(i).padStart(2, '0')}.000Z`);
    nativeHistory(h, count);
    backfill(h.peer);
    const before = await exhaustedCursor(h);
    await h.move.run();
    const calls = recordHistoryRequests(h);
    const pages = await historyPages(h, 5, before, calls);
    assert.deepEqual([...pages].reverse().flatMap(page => page.contents),
      Array.from({ length: 8 }, (_, i) => `local-${i}`));
    assert.ok(pages.every(page => page.calls > 0));
    observations.push(pages.map(page => page.calls));
  }
  assert.deepEqual(observations[0], observations[1]);
});

test('fresh pages after move use one home request per page', async t => {
  for (const count of [9, 99]) {
    const h = await connected(t);
    insert(h.home, 'home-window', 'user', 'H0', {}, '2026-11-01T00:00:00.000Z');
    insert(h.home, 'home-window', 'user', 'H2', {}, '2026-11-01T00:00:05.000Z');
    for (let i = 1; i <= count; i++) insert(h.peer, 'member-window', 'user', `L${i}`, {},
      `2026-11-01T00:00:01.${String(i).padStart(3, '0')}Z`);
    backfill(h.peer);
    await h.move.run();
    assert.equal(h.selection.moveProgress('local').status, 'done');
    assert.deepEqual([homeRows(h.home).length, localRows(h.peer).length, backups(h.peer).length], [count + 2, 0, count]);
    const calls = recordHistoryRequests(h);
    const pages = await historyPages(h, 2, null, calls);
    assert.deepEqual([...pages].reverse().flatMap(page => page.contents),
      ['H0', ...Array.from({ length: count }, (_, i) => `L${i + 1}`), 'H2']);
    assert.deepEqual(pages.map(page => page.calls), Array(Math.ceil((count + 2) / 2)).fill(1));
  }
});
