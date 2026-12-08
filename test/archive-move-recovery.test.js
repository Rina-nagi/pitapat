'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeAgent } = require('../src/config');
const HubService = require('../desktop/main/HubService');
const { connected, insert, backfill, localRows, backups, homeRows } = require('./archive-move-fixture.cjs');

test('real export and HubMove split a window over 200 rows and each home request stays within REQUEST_BYTES', async t => {
  const { REQUEST_BYTES } = require('../src/lib/dm-attachments');
  const { pairKey } = require('../src/lib/home-dm-matches');
  const h = await connected(t);
  for (let i = 0; i < 211; i++) insert(h.peer, 'member-window', 'user', `batch-original-${i}`);
  backfill(h.peer);
  const window = h.peer.ctx.manager.get('member-window');
  const repository = h.peer.ctx.conversationArchive.repository;
  const first = repository.movePage(window, 0, pairKey, REQUEST_BYTES).rows[0];
  const bytes = Buffer.byteLength(JSON.stringify(first));
  const limited = repository.movePage(window, 0, pairKey, bytes);
  assert.equal(limited.rows.length, 1, 'same production paging method respects the byte boundary');
  assert.equal(limited.done, false);
  assert.equal(repository.movePage(window, limited.after, pairKey, bytes).rows[0].entry.messageId, 2);
  await h.move.run();
  assert.equal(h.selection.moveProgress('local').status, 'done');
  const imports = h.calls.filter(([, , route]) => route === '/api/archive-move/import');
  assert.deepEqual(imports.map(([, , , body]) => body.rows.length), [200, 11]);
  assert.ok(imports.every(([, , , body]) => Buffer.byteLength(JSON.stringify(body)) <= REQUEST_BYTES));
  assert.equal(homeRows(h.home).length, 211); assert.equal(backups(h.peer).length, 211);
  assert.equal(localRows(h.peer).length, 0);
});

test('the App beat resumes one online export timeout and moves real originals exactly once', async t => {
  t.after(() => t.mock.timers.reset());
  const h = await connected(t);
  insert(h.peer, 'member-window', 'user', 'online-timeout-original');
  insert(h.peer, 'member-window', 'assistant', 'online-timeout-answer', { caller: 'dm' });
  backfill(h.peer);
  let fail = true;
  const devices = { hubDevices: () => h.devices, hubSsh: () => ({ connection: () => h.home }),
    setHubService() {}, setLocalHomeBridge() {} };
  const hub = new HubService({ userData: h.peer.root, devices, server: { connection: () => h.peer },
    logger: message => h.warnings.push(message), sendEvent() {}, fetch: (value, options) => {
      if (new URL(value).pathname === '/api/archive-move/export' && fail) {
        fail = false;
        throw new DOMException('one request timeout', 'TimeoutError');
      }
      return fetch(value, options);
    } });
  h.peer.onClose(() => hub.destroy());
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  hub.pollHome(true); await hub.move.running;
  assert.equal(hub.selection.moveProgress('local').status, 'blocked');
  assert.equal(localRows(h.peer).length, 2);
  assert.equal(homeRows(h.home).length, 0); assert.equal(backups(h.peer).length, 0);
  t.mock.timers.tick(60000); await hub.move.running;
  assert.equal(hub.selection.moveProgress('local').status, 'done');
  assert.deepEqual(homeRows(h.home).map(row => row.content), ['online-timeout-original', 'online-timeout-answer']);
  assert.equal(localRows(h.peer).length, 0); assert.equal(backups(h.peer).length, 2);
  t.mock.timers.tick(60000); await hub.move.running;
  assert.equal(homeRows(h.home).length, 2); assert.equal(backups(h.peer).length, 2);
});

test('an App after import-before-commit interruption replays existing rows and then moves all local originals', async t => {
  const h = await connected(t);
  for (let i = 0; i < 2; i++) insert(h.peer, 'member-window', 'user', `interrupted-original-${i}`);
  backfill(h.peer);
  const page = (await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 })).body;
  const accepted = await h.home.request('POST', '/api/archive-move/import', { device: page.device, rows: page.rows });
  assert.deepEqual(accepted.body, { imported: 2, duplicate: 0 });
  assert.equal(localRows(h.peer).length, 2); assert.equal(backups(h.peer).length, 0);
  await h.move.run();
  assert.equal(h.selection.moveProgress('local').status, 'done');
  assert.equal(homeRows(h.home).length, 2); assert.equal(backups(h.peer).length, 2);
  assert.equal(localRows(h.peer).length, 0);
});

test('export moves only local home-identity windows, leaving standalone and hosted device partitions intact', async t => {
  const h = await connected(t);
  const member = h.peer.ctx.manager.get('member-window');
  const standalone = normalizeAgent({ ...member, id: 'standalone', homeIdentity: undefined }, h.peer.ctx.config.workspaces);
  assert.equal(h.peer.ctx.manager.add(standalone), true);
  const hosted = { ...h.home.ctx.manager.get('home-window'), id: 'hosted-other', bridgedDevice: 'unrelated-device' };
  assert.equal(h.peer.ctx.manager.registerBridged(hosted), true);
  insert(h.peer, 'member-window', 'user', 'belongs-at-home');
  insert(h.peer, 'standalone', 'user', 'standalone-stays-here');
  insert(h.peer, 'hosted-other', 'user', 'other-device-stays-here');
  backfill(h.peer);
  const exported = await h.peer.request('POST', '/api/archive-move/export', {});
  assert.equal(exported.status, 200);
  assert.deepEqual(exported.body.windows.map(window => window.windowId), ['member-window']);
  for (const windowId of ['standalone', 'hosted-other']) {
    const denied = await h.peer.request('POST', '/api/archive-move/export', { windowId, after: 0 });
    assert.equal(denied.status, 409); assert.equal(denied.body.code, 'not_a_home_window');
  }
  await h.move.run();
  assert.equal(h.selection.moveProgress('local').status, 'done');
  assert.deepEqual(homeRows(h.home).map(row => row.content), ['belongs-at-home']);
  assert.equal(backups(h.peer).length, 1);
  for (const [windowId, content] of [['standalone', 'standalone-stays-here'], ['hosted-other', 'other-device-stays-here']])
    assert.deepEqual(h.peer.ctx.store.msg.all.all(`dm-${windowId}`).map(row => row.content), [content]);
});

for (const broken of ['member-read', 'home-write']) test(`unavailable ${broken} database blocks the App without moving original messages`, async t => {
  const h = await connected(t);
  insert(h.peer, 'member-window', 'user', 'database-failure-original');
  backfill(h.peer);
  const before = localRows(h.peer);
  if (broken === 'member-read') h.peer.ctx.store.db.exec('DROP TABLE conversation_message_origins');
  else h.home.ctx.store.db.exec('DROP TABLE conversation_device_imports');
  await h.move.run();
  assert.equal(h.selection.moveProgress('local').status, 'blocked');
  assert.equal(h.selection.moveProgress('local').reason, 'archive_move_failed');
  assert.deepEqual(localRows(h.peer), before);
  assert.equal(backups(h.peer).length, 0);
  assert.equal(homeRows(h.home).length, 0);
  assert.ok(h.warnings.some(message => /原件.*保留/.test(message)));
});
