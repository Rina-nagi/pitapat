'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, insert, backfill } = require('./archive-move-fixture.cjs');
const { useMainHistory, useMainMatches } = require('./archive-move-main.cjs');
const ConversationRepository = require('../src/lib/ConversationRepository');
const MovedHistory = require('../src/lib/MovedConversationHistory');

function record(h) {
  const bridge = h.peer.ctx.homeBridge, request = bridge.requestData.bind(bridge), calls = [];
  bridge.requestData = (method, route, ...args) => {
    calls.push({ method, route });
    return request(method, route, ...args);
  };
  return calls;
}

async function pages(h, limit, before, calls) {
  const result = [];
  for (let i = 0; i < 100; i++) {
    const start = calls.length;
    const page = await h.peer.request('GET', `/api/agent/member-window/history?limit=${limit}`
      + (before ? `&before=${encodeURIComponent(before)}` : ''));
    assert.equal(page.status, 200, page.text);
    result.push({ contents: page.body.messages.map(row => row.content), calls: calls.length - start });
    before = page.body.older;
    if (before === null) return result;
  }
  assert.fail('mixed-version history did not finish');
}

function mixedRows(h) {
  for (const [role, content, second] of [['system', 'S0', 0], ['system', 'S1', 1], ['user', 'U2', 2], ['system', 'S3', 3]])
    insert(h.peer, 'member-window', role, content, {}, `2026-11-01T00:00:0${second}.000Z`);
  backfill(h.peer);
}

test('old member reads new home; matches body is byte-for-byte main', async t => {
  const h = await connected(t);
  insert(h.home, 'home-window', 'user', 'native-older', {}, '2026-10-31T00:00:00.000Z');
  insert(h.peer, 'member-window', 'user', 'first-original');
  insert(h.peer, 'member-window', 'user', 'second-original');
  backfill(h.peer);
  const exported = await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 });
  assert.equal(exported.status, 200);
  const { device, rows } = exported.body;
  assert.deepEqual((await h.home.request('POST', '/api/archive-move/import', { device, rows })).body,
    { imported: 2, duplicate: 0 });
  const body = { homeIdentityId: 'home-window', rows: rows.map(line => ({ messageId: line.entry.messageId,
    projection: ConversationRepository.projection(line.entry) })) };
  const current = await h.home.request('POST', '/api/archive-move/matches', body, h.deviceKey);
  assert.equal(current.status, 200);
  assert.equal(current.headers.get(MovedHistory.SOURCE_HEADER), MovedHistory.SOURCE_VERSION);
  const restore = useMainMatches(h.home);
  const main = await h.home.request('POST', '/api/archive-move/matches', body, h.deviceKey);
  assert.equal(main.status, 200);
  assert.equal(main.headers.get(MovedHistory.SOURCE_HEADER), null);
  assert.equal(current.text, main.text);
  assert.equal(main.text, '[true,true]');
  restore();
  useMainHistory(h.peer);
  const calls = record(h), history = await pages(h, 1, null, calls);
  assert.deepEqual(history.flatMap(page => page.contents), ['second-original', 'first-original', 'native-older']);
  assert.ok(calls.some(call => call.route === '/api/archive-move/matches'));
});

test('new member with old home keeps ordinary F1/F2 pages and request counts equal to main', async t => {
  for (const scenario of ['F1', 'F2']) {
    const h = await connected(t);
    useMainHistory(h.home); useMainMatches(h.home);
    if (scenario === 'F1') {
      mixedRows(h);
      await h.move.run();
      assert.equal(h.selection.moveProgress('local').status, 'done');
    } else {
      for (let i = 0; i < 20; i++) {
        const at = `00:00:${String(i).padStart(2, '0')}.000Z`;
        insert(h.peer, 'member-window', 'system', `local-${i}`, {}, `2026-11-01T${at}`);
        insert(h.home, 'home-window', 'user', `native-${i}`, {}, `2026-11-02T${at}`);
      }
      backfill(h.peer);
    }
    const calls = record(h), restore = useMainHistory(h.peer), limit = scenario === 'F1' ? 2 : 5;
    const main = await pages(h, limit, null, calls);
    restore();
    const current = await pages(h, limit, null, calls);
    assert.ok(main.some(page => page.calls > 0));
    assert.deepEqual(current, main, scenario);
    if (scenario === 'F1') assert.deepEqual(current.map(page => page.contents), [['U2', 'S3'], ['S0', 'S1']]);
    else assert.deepEqual(current.slice(4).map(page => page.calls), [0, 0, 0, 0]);
  }
});

test('unmarked main cursor with old home probes once then keeps main results without an error', async t => {
  const h = await connected(t);
  useMainHistory(h.home); useMainMatches(h.home);
  mixedRows(h);
  await h.move.run();
  const restore = useMainHistory(h.peer), calls = record(h);
  const first = await h.peer.request('GET', '/api/agent/member-window/history?limit=2');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.messages.map(row => row.content), ['U2', 'S3']);
  assert.equal(Object.hasOwn(JSON.parse(Buffer.from(first.body.older, 'base64url')), 'a'), false);
  const main = await pages(h, 1, first.body.older, calls);
  restore();
  const start = calls.length, current = await pages(h, 1, first.body.older, calls);
  assert.deepEqual(current.map(page => page.contents), main.map(page => page.contents));
  assert.deepEqual(current.map(page => page.calls), [1, 0]);
  const probes = calls.slice(start);
  assert.equal(probes.length, 1);
  const scope = JSON.parse(Buffer.from(new URL(probes[0].route, h.home.baseUrl).searchParams.get('before'), 'base64url'));
  assert.equal(scope.v, 4);
  assert.equal(scope.q, 'source');
});

for (const home of ['new', 'disconnected']) test(`unmarked pre-move main cursor with ${home} home`, async t => {
  const h = await connected(t);
  insert(h.peer, 'member-window', 'user', 'earlier-original');
  insert(h.peer, 'member-window', 'user', 'later-original');
  backfill(h.peer);
  const restore = useMainHistory(h.peer);
  const first = await h.peer.request('GET', '/api/agent/member-window/history?limit=1');
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.messages.map(row => row.content), ['later-original']);
  assert.equal(Object.hasOwn(JSON.parse(Buffer.from(first.body.older, 'base64url')), 'a'), false);
  restore();
  await h.move.run();
  assert.equal(h.selection.moveProgress('local').status, 'done');
  if (home === 'disconnected') {
    h.home.server.closeAllConnections();
    await new Promise(resolve => h.home.server.close(resolve));
  }
  const calls = record(h);
  const page = await h.peer.request('GET', `/api/agent/member-window/history?limit=1&before=${first.body.older}`);
  assert.equal(calls.length, 1);
  if (home === 'new') {
    assert.equal(page.status, 200);
    assert.deepEqual(page.body.messages.map(row => row.content), ['earlier-original']);
    assert.equal(page.body.older, null);
  } else {
    assert.equal(page.status, 502);
    assert.deepEqual(page.body, { error: 'home_history_unavailable' });
  }
});
