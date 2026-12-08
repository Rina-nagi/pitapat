'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runDailyBackup } = require('../src/lib/db-backup');
const { connected, insert, backfill, localRows, homeRows } = require('./archive-move-fixture.cjs');

test('a home window taken by another device rejects import without adding a row', async t => {
  const h = await connected(t);
  insert(h.peer, 'member-window', 'user', 'taken-original');
  backfill(h.peer);
  const page = (await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 })).body;
  const denied = await h.home.request('POST', '/api/archive-move/import', { device: 'another-device', rows: page.rows });
  assert.equal(denied.status, 409); assert.equal(denied.body.code, 'not_registered');
  assert.equal(homeRows(h.home).length, 0);
  const accepted = await h.home.request('POST', '/api/archive-move/import', { device: page.device, rows: page.rows });
  assert.deepEqual(accepted.body, { imported: 1, duplicate: 0 });
  assert.equal(homeRows(h.home).length, 1);
});

test('an old archive row imported at a collision id stays moved after reopening and backfill', async t => {
  const { open } = require('../src/db');
  const ConversationRepository = require('../src/lib/ConversationRepository');
  const ConversationArchive = require('../kit/core/conversationArchive/ConversationArchive');
  const conversationScope = require('../kit/core/conversationArchive/conversationScope');
  const h = await connected(t);
  insert(h.peer, 'member-window', 'system', 'keep-first-id');
  insert(h.peer, 'member-window', 'user', 'database-original-at-source-id');
  backfill(h.peer);
  const window = h.peer.ctx.manager.get('member-window'), scope = conversationScope(window);
  const entry = { ...h.peer.ctx.conversationArchive.repository.entries(scope)[0],
    content: 'legacy-collision-original', at: '2026-10-01T00:00:00.000Z' };
  const file = h.peer.ctx.conversationArchive.fileFor(scope.workspaceId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(entry) + '\n');
  backfill(h.peer);
  const collision = localRows(h.peer).find(row => row.content === entry.content);
  assert.ok(collision); assert.notEqual(collision.id, entry.messageId);
  await h.move.run();
  assert.equal(h.selection.moveProgress('local').status, 'done');
  assert.deepEqual(homeRows(h.home).map(row => row.content), ['legacy-collision-original', 'database-original-at-source-id']);
  assert.deepEqual(localRows(h.peer).map(row => row.content), ['keep-first-id']);
  const reopened = open(path.join(h.peer.root, 'store.db'));
  h.peer.onClose(() => reopened.close());
  const archive = new ConversationArchive({ directory: path.join(h.peer.root, 'archive'),
    repository: new ConversationRepository(reopened), getOrigins: () => [window], onReport() {} });
  assert.equal(archive.backfill(runDailyBackup({ db: reopened.db, dbPath: path.join(h.peer.root, 'store.db') })).ready, true);
  assert.deepEqual(localRows(h.peer).map(row => row.content), ['keep-first-id']);
  assert.deepEqual(archive.repository.archiveMessageIds([entry], scope), [null]);
});

test('a fresh row before a conflicting imported row rolls the whole home batch back', async t => {
  const h = await connected(t);
  insert(h.peer, 'member-window', 'user', 'already-imported-original');
  insert(h.peer, 'member-window', 'user', 'new-original-before-conflict');
  backfill(h.peer);
  const page = (await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 })).body;
  const accepted = await h.home.request('POST', '/api/archive-move/import', { device: page.device, rows: [page.rows[0]] });
  assert.deepEqual(accepted.body, { imported: 1, duplicate: 0 });
  h.home.ctx.store.db.prepare('UPDATE messages SET content = ? WHERE id = ?').run('changed-at-home', homeRows(h.home)[0].id);
  const before = homeRows(h.home);
  const denied = await h.home.request('POST', '/api/archive-move/import', { device: page.device, rows: [page.rows[1], page.rows[0]] });
  assert.equal(denied.status, 409); assert.equal(denied.body.code, 'import_conflict');
  assert.deepEqual(homeRows(h.home), before);
  assert.equal(localRows(h.peer).length, 2);
});
