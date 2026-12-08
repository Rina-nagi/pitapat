'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, insert, backfill, localRows, backups, historyPages } = require('./archive-move-fixture.cjs');
const { useMainHistory } = require('./archive-move-main.cjs');

test('moved originals between local-only rows are each displayed once', async t => {
  const h = await connected(t);
  for (const [role, content, second] of [['system', 'S0', 0], ['system', 'S1', 1],
    ['user', 'U2', 2], ['system', 'S3', 3]]) {
    insert(h.peer, 'member-window', role, content, {}, `2026-11-01T00:00:0${second}.000Z`);
  }
  backfill(h.peer);
  await h.move.run();
  const pages = await historyPages(h, 2, null, []);
  assert.deepEqual(pages.map(page => page.contents), [['U2', 'S3'], ['S0', 'S1']]);
  assert.deepEqual(pages.flatMap(page => page.contents).sort(), ['S0', 'S1', 'S3', 'U2']);
});

test('new cursors distinguish a pre-move page from a fresh post-move page with the same local anchor', async t => {
  const h = await connected(t);
  for (const [role, content, second] of [['system', 'S0', 0], ['system', 'S1', 1], ['user', 'U2', 2], ['system', 'S3', 3]])
    insert(h.peer, 'member-window', role, content, {}, `2026-11-01T00:00:0${second}.000Z`);
  backfill(h.peer);
  const prior = await h.peer.request('GET', '/api/agent/member-window/history?limit=1');
  assert.equal(prior.status, 200);
  assert.deepEqual(prior.body.messages.map(row => row.content), ['S3']);
  await h.move.run();
  assert.equal(h.selection.moveProgress('local').status, 'done');
  const fresh = await h.peer.request('GET', '/api/agent/member-window/history?limit=2');
  assert.equal(fresh.status, 200);
  assert.deepEqual(fresh.body.messages.map(row => row.content), ['U2', 'S3']);
  const before = JSON.parse(Buffer.from(prior.body.older, 'base64url'));
  const after = JSON.parse(Buffer.from(fresh.body.older, 'base64url'));
  assert.deepEqual(before.l, after.l);
  assert.deepEqual(before.h, after.h);
  assert.equal(before.a.m, 0);
  assert.equal(after.a.m, 3);
  const resumed = await h.peer.request('GET', `/api/agent/member-window/history?limit=2&before=${prior.body.older}`);
  assert.equal(resumed.status, 200);
  assert.deepEqual(resumed.body.messages.map(row => row.content), ['S1', 'U2']);
  assert.equal(typeof resumed.body.older, 'string');
  const continued = await h.peer.request('GET', `/api/agent/member-window/history?limit=2&before=${fresh.body.older}`);
  assert.equal(continued.status, 200);
  assert.deepEqual(continued.body.messages.map(row => row.content), ['S0', 'S1']);
  assert.equal(continued.body.older, null);
});

async function reusedOriginalIds(t) {
  const h = await connected(t);
  const old = ['old-first', 'old-second'].map(content => insert(h.peer, 'member-window', 'user', content));
  backfill(h.peer);
  await h.move.run();
  assert.equal(h.selection.moveProgress('local').status, 'done');
  assert.equal(localRows(h.peer).length, 0);
  const ts = '2026-11-02T00:00:00.000Z';
  const reused = ['new-first', 'new-second'].map(content => insert(h.peer, 'member-window', 'user', content, {}, ts));
  assert.deepEqual(reused, old);
  insert(h.home, 'home-window', 'user', 'native-same-time', {}, ts);
  return h;
}

test('fresh history after reused ids and two migrations equals main', async t => {
  const h = await reusedOriginalIds(t);
  h.selection.save(value => { value.members.local.configFingerprint = 'joined-family-config-changed'; });
  await h.move.run();
  assert.equal(h.selection.moveProgress('local').status, 'done');
  assert.equal(localRows(h.peer).length, 0);
  assert.equal(backups(h.peer).length, 4);
  const current = (await historyPages(h, 1, null, [])).flatMap(page => page.contents);
  const restore = useMainHistory(h.peer);
  const main = (await historyPages(h, 1, null, [])).flatMap(page => page.contents);
  restore();
  assert.deepEqual(current, ['new-second', 'new-first', 'native-same-time', 'old-second', 'old-first']);
  assert.equal(new Set(current).size, current.length);
  assert.deepEqual(current, main);
});

test('old page across reused ids and the second migration stays valid without replay', async t => {
  const h = await reusedOriginalIds(t), url = '/api/agent/member-window/history?limit=1';
  const first = await h.peer.request('GET', url);
  const restore = useMainHistory(h.peer);
  const mainFirst = await h.peer.request('GET', url);
  restore();
  for (const page of [first, mainFirst]) {
    assert.equal(page.status, 200);
    assert.equal(typeof page.body.older, 'string');
  }
  h.selection.save(value => { value.members.local.configFingerprint = 'joined-family-config-changed'; });
  await h.move.run();
  assert.equal(h.selection.moveProgress('local').status, 'done');
  assert.equal(localRows(h.peer).length, 0);
  assert.equal(backups(h.peer).length, 4);
  const current = [...first.body.messages.map(row => row.content),
    ...(await historyPages(h, 1, first.body.older, [])).flatMap(page => page.contents)];
  const restoreMain = useMainHistory(h.peer);
  const main = [...mainFirst.body.messages.map(row => row.content),
    ...(await historyPages(h, 1, mainFirst.body.older, [])).flatMap(page => page.contents)];
  restoreMain();
  assert.equal(new Set(current).size, current.length);
  assert.equal(new Set(main).size, main.length);
  console.log('C015_CROSS_MOVE_COST ' + JSON.stringify({ current, main }));
});
