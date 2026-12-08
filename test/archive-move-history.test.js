'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, insert, backfill, localRows, backups, homeRows } = require('./archive-move-fixture.cjs');

test('C005 member history is not doubled between import and commit or while count mismatch blocks the move', async t => {
  const h = await connected(t);
  for (let i = 0; i < 23; i++) insert(h.peer, 'member-window', 'user', i < 2 ? 'identical-original' : `original-${i}`);
  insert(h.peer, 'member-window', 'assistant', 'direct-reply', { caller: 'dm' });
  backfill(h.peer);
  const manifest = (await h.peer.request('POST', '/api/archive-move/export', {})).body.windows[0];
  const page = (await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 })).body;
  const accepted = await h.home.request('POST', '/api/archive-move/import', { device: page.device, rows: page.rows });
  assert.deepEqual(accepted.body, { imported: 24, duplicate: 0 });
  assert.equal(localRows(h.peer).length, 24); assert.equal(homeRows(h.home).length, 24);
  const bridge = h.peer.ctx.homeBridge, original = bridge.requestData.bind(bridge), calls = [];
  t.mock.method(bridge, 'requestData', (...args) => { calls.push(args); return original(...args); });
  const during = await h.peer.request('GET', '/api/agent/member-window/history?limit=200');
  assert.equal(during.status, 200);
  assert.equal(during.body.messages.length, 24);
  assert.equal(during.body.messages.filter(row => row.content === 'identical-original').length, 2);
  assert.ok(during.body.messages.every(row => String(row.id).startsWith('home:')));
  const matches = () => calls.filter(([, route]) => route === '/api/archive-move/matches');
  assert.equal(matches().length, 2, 'two batches bracket the home page for all 24 originals, never one per original');
  const mismatch = await h.peer.request('POST', '/api/archive-move/commit', { ...manifest, count: manifest.count + 1 });
  assert.equal(mismatch.status, 409); assert.equal(mismatch.body.code, 'count_changed');
  const blocked = await h.peer.request('GET', '/api/agent/member-window/history?limit=200');
  assert.equal(blocked.status, 200); assert.equal(blocked.body.messages.length, 24);
  assert.equal(localRows(h.peer).length, 24); assert.equal(backups(h.peer).length, 0);
  assert.equal(matches().length, 4);
  await h.move.run();
  calls.length = 0;
  const finished = await h.peer.request('GET', '/api/agent/member-window/history?limit=200');
  assert.equal(finished.status, 200); assert.equal(finished.body.messages.length, 24);
  assert.equal(matches().length, 0, 'moved originals leave no extra home query');
  assert.equal(localRows(h.peer).length, 0); assert.equal(backups(h.peer).length, 24);
});

test('C005 matches uses only the bound device own window and exact POST through the real bridge', async t => {
  const { randomUUID } = require('node:crypto');
  const ConversationRepository = require('../src/lib/ConversationRepository');
  const h = await connected(t), bridge = h.peer.ctx.homeBridge;
  insert(h.peer, 'member-window', 'user', 'bound-device-original');
  backfill(h.peer);
  const page = (await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 })).body;
  const body = { homeIdentityId: 'home-window', rows: page.rows.map(line =>
    ({ messageId: line.entry.messageId, projection: ConversationRepository.projection(line.entry) })) };
  assert.deepEqual(await bridge.requestData('post', '/api/archive-move/matches', body), [false]);
  assert.deepEqual((await h.home.request('POST', '/api/archive-move/import', { device: page.device, rows: page.rows })).body,
    { imported: 1, duplicate: 0 });
  assert.deepEqual(await bridge.requestData('post', '/api/archive-move/matches', body), [true]);
  for (const invalid of [{ ...body, device: page.device }, { ...body, rows: [{ ...body.rows[0], partition: 'forged' }] }])
    await assert.rejects(bridge.requestData('post', '/api/archive-move/matches', invalid), { statusCode: 400 });
  await assert.rejects(bridge.requestData('post', '/api/archive-move/matches', { ...body, homeIdentityId: 'other-window' }),
    { statusCode: 403 });
  const other = await h.home.request('POST', '/api/device-keys', { name: 'other-device', issueId: randomUUID() });
  assert.equal(other.status, 200);
  assert.equal((await h.home.request('POST', '/api/archive-move/matches', body, other.body.key)).status, 403);
  assert.equal((await h.home.request('POST', '/api/archive-move/matches', body)).status, 403);
  await assert.rejects(bridge.requestData('get', '/api/archive-move/matches', body), { code: 'unsupported_endpoint' });
  await assert.rejects(bridge.requestData('post', '/api/archive-move/matches?extra=1', body), { code: 'unsupported_endpoint' });
  bridge.connection.kind = undefined;
  await assert.rejects(bridge.requestData('post', '/api/archive-move/matches', body), { code: 'unsupported_endpoint' });
});

test('C005 a new projection at the same member row number remains visible beside the imported original', async t => {
  const h = await connected(t);
  const id = insert(h.peer, 'member-window', 'user', 'imported-original');
  backfill(h.peer);
  const page = (await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 })).body;
  assert.deepEqual((await h.home.request('POST', '/api/archive-move/import', { device: page.device, rows: page.rows })).body,
    { imported: 1, duplicate: 0 });
  h.peer.ctx.store.db.prepare('UPDATE messages SET content = ? WHERE id = ?').run('different-original', id);
  const history = await h.peer.request('GET', '/api/agent/member-window/history?limit=200');
  assert.equal(history.status, 200);
  assert.deepEqual(history.body.messages.map(row => row.content).sort(), ['different-original', 'imported-original']);
});

for (const committed of [false, true]) test(`history cursor survives import after the first home page read; committed=${committed}`, async t => {
  const h = await connected(t);
  for (let i = 0; i < 2; i++) insert(h.peer, 'member-window', 'user', `original-${i}`);
  backfill(h.peer);
  const manifest = (await h.peer.request('POST', '/api/archive-move/export', {})).body.windows[0];
  const exported = (await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 })).body;
  const bridge = h.peer.ctx.homeBridge;
  const requestData = bridge.requestData.bind(bridge);
  let moved = false;
  t.mock.method(bridge, 'requestData', async (method, route, body) => {
    const response = await requestData(method, route, body);
    if (!moved && method === 'get' && route.startsWith('/api/agent/home-window/history?')) {
      moved = true;
      const imported = await h.home.request('POST', '/api/archive-move/import', { device: exported.device, rows: exported.rows });
      assert.equal(imported.status, 200);
      assert.deepEqual(imported.body, { imported: 2, duplicate: 0 });
      if (committed) assert.equal((await h.peer.request('POST', '/api/archive-move/commit', manifest)).status, 200);
    }
    return response;
  });
  const first = await h.peer.request('GET', '/api/agent/member-window/history?limit=1');
  assert.equal(moved, true);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.messages.map(row => row.content), ['original-1']);
  assert.ok(first.body.older);
  const second = await h.peer.request('GET', `/api/agent/member-window/history?limit=1&before=${first.body.older}`);
  assert.equal(second.status, 200, 'the cursor issued before moving local rows must remain usable');
  assert.deepEqual(second.body.messages.map(row => row.content), ['original-0']);
  assert.equal(second.body.older, null);
  assert.equal(new Set([...first.body.messages, ...second.body.messages].map(row => row.id)).size, 2);
  assert.equal(homeRows(h.home).length, 2);
  assert.equal(localRows(h.peer).length, committed ? 0 : 2);
  assert.equal(backups(h.peer).length, committed ? 2 : 0);
});

for (const committed of [false, true]) test(`history keeps one original when import follows the home page read; committed=${committed}`, async t => {
  const h = await connected(t);
  insert(h.peer, 'member-window', 'user', 'imported-during-history');
  backfill(h.peer);
  const manifest = (await h.peer.request('POST', '/api/archive-move/export', {})).body.windows[0];
  const exported = (await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 })).body;
  const bridge = h.peer.ctx.homeBridge;
  const requestData = bridge.requestData.bind(bridge);
  let moved = false;
  t.mock.method(bridge, 'requestData', async (method, route, body) => {
    const response = await requestData(method, route, body);
    if (!moved && method === 'get' && route.startsWith('/api/agent/home-window/history?')) {
      moved = true;
      const imported = await h.home.request('POST', '/api/archive-move/import', { device: exported.device, rows: exported.rows });
      assert.equal(imported.status, 200);
      assert.deepEqual(imported.body, { imported: 1, duplicate: 0 });
      if (committed) assert.equal((await h.peer.request('POST', '/api/archive-move/commit', manifest)).status, 200);
    }
    return response;
  });
  const history = await h.peer.request('GET', '/api/agent/member-window/history?limit=200');
  assert.equal(moved, true);
  assert.equal(history.status, 200);
  assert.deepEqual(history.body.messages.map(row => row.content), ['imported-during-history']);
  assert.ok(String(history.body.messages[0].id).startsWith('home:'));
  assert.equal(history.body.older, null);
  assert.equal(homeRows(h.home).length, 1);
  assert.equal(localRows(h.peer).length, committed ? 0 : 1);
  assert.equal(backups(h.peer).length, committed ? 1 : 0);
});
