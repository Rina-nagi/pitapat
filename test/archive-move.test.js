'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runDailyBackup } = require('../src/lib/db-backup');
const { connected, insert, backfill, localRows, backups, homeRows } = require('./archive-move-fixture.cjs');

test('real two-backend HubMove preserves same-millisecond identical distinct rows, history and full local backups', async t => {
  const h = await connected(t);
  for (let i = 0; i < 23; i++) insert(h.peer, 'member-window', 'user', i < 2 ? 'identical-original' : `original-${i}`);
  insert(h.peer, 'member-window', 'assistant', 'direct-reply', { caller: 'dm' });
  for (const caller of ['group:bridge', 'dm:home', 'meeting', 'wash']) insert(h.peer, 'member-window', 'assistant', caller, { caller });
  insert(h.peer, 'member-window', 'assistant', 'unknown-caller');
  insert(h.peer, 'member-window', 'system', 'process-only');
  backfill(h.peer);
  const originals = localRows(h.peer).filter(row => row.role === 'user' || row.content === 'direct-reply');
  await h.move.run();
  assert.equal(homeRows(h.home).length, 24);
  assert.equal(homeRows(h.home).filter(row => row.content === 'identical-original').length, 2);
  assert.ok(homeRows(h.home).every(row => row.ts === '2026-11-01T00:00:00.000Z'));
  assert.deepEqual(backups(h.peer).map(row => JSON.parse(row.message_json)), originals.map(row => ({ ...row })));
  assert.equal(localRows(h.peer).length, 6, 'process rows stay local');
  assert.equal(h.selection.moveProgress('local').status, 'done');
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.peer.root, 'hub.json'), 'utf8')).archiveMoves.local.status, 'done');
  const homeHistory = await h.home.request('GET', '/api/agent/home-window/history?limit=200');
  const peerHistory = await h.peer.request('GET', '/api/agent/member-window/history?limit=200');
  assert.equal(homeHistory.status, 200); assert.equal(peerHistory.status, 200);
  assert.equal(homeHistory.body.messages.length, 24);
  assert.equal(peerHistory.body.messages.length, 30);
  assert.equal(peerHistory.body.messages.filter(row => row.content === 'identical-original').length, 2);
  const exported = await h.peer.request('POST', '/api/archive-move/export', {});
  assert.equal(exported.body.windows[0].count, 0);
  await h.move.retry();
  assert.equal(homeRows(h.home).length, 24, 'retry never duplicates moved lines');
  assert.equal(backups(h.peer).length, 24);
});

test('C001 reused source row number with new projection is a new home row and a second ordinary backup source id', async t => {
  const h = await connected(t);
  insert(h.peer, 'member-window', 'system', 'keep-number-one');
  const first = insert(h.peer, 'member-window', 'user', 'first-original');
  backfill(h.peer);
  await h.move.run();
  assert.equal(h.selection.moveProgress('local').status, 'done');
  const second = insert(h.peer, 'member-window', 'user', 'new-original-after-move');
  assert.equal(second, first, 'production messages INTEGER PRIMARY KEY actually reused the number');
  h.selection.recordMove('local', { homeDeviceId: 'home', status: 'pending' });
  await h.move.retry();
  assert.equal(h.selection.moveProgress('local').status, 'done');
  assert.deepEqual(homeRows(h.home).map(row => row.content), ['first-original', 'new-original-after-move']);
  assert.deepEqual(backups(h.peer).map(row => row.source_id), [first, first]);
  assert.equal(localRows(h.peer).filter(row => row.role === 'user').length, 0);
});

test('import again before commit counts existing rows, but changing the claimed home row conflicts atomically', async t => {
  const h = await connected(t);
  insert(h.peer, 'member-window', 'user', 'one-original');
  insert(h.peer, 'member-window', 'user', 'two-original');
  backfill(h.peer);
  const exported = await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 });
  assert.equal(exported.status, 200);
  const payload = { device: exported.body.device, rows: exported.body.rows };
  const first = await h.home.request('POST', '/api/archive-move/import', payload);
  assert.deepEqual(first.body, { imported: 2, duplicate: 0 });
  const again = await h.home.request('POST', '/api/archive-move/import', payload);
  assert.deepEqual(again.body, { imported: 0, duplicate: 2 });
  h.home.ctx.store.db.prepare('UPDATE messages SET content = ? WHERE id = ?').run('changed-at-home', homeRows(h.home)[1].id);
  const conflict = await h.home.request('POST', '/api/archive-move/import', { ...payload, rows: [payload.rows[1], payload.rows[0]] });
  assert.equal(conflict.status, 409); assert.equal(conflict.body.code, 'import_conflict');
  assert.equal(homeRows(h.home).length, 2);
  assert.equal(localRows(h.peer).length, 2);
  assert.equal(backups(h.peer).length, 0);
});

test('source commit recount and same-count content verification protect originals before any backup', async t => {
  const h = await connected(t);
  const id = insert(h.peer, 'member-window', 'user', 'before-snapshot');
  backfill(h.peer);
  const manifest = (await h.peer.request('POST', '/api/archive-move/export', {})).body.windows[0];
  h.peer.ctx.store.db.prepare('UPDATE messages SET content = ? WHERE id = ?').run('after-snapshot', id);
  const changed = await h.peer.request('POST', '/api/archive-move/commit', manifest);
  assert.equal(changed.status, 409); assert.equal(changed.body.code, 'count_changed');
  assert.equal(backups(h.peer).length, 0); assert.equal(localRows(h.peer)[0].content, 'after-snapshot');
  insert(h.peer, 'member-window', 'user', 'another-original');
  const count = await h.peer.request('POST', '/api/archive-move/commit', manifest);
  assert.equal(count.status, 409); assert.equal(count.body.code, 'count_changed');
  assert.equal(localRows(h.peer).length, 2); assert.equal(backups(h.peer).length, 0);
});

test('home pairKey ownership is checked at home, not inferred from the member copy', async t => {
  const h = await connected(t);
  insert(h.home, 'home-window', 'user', 'already-at-home', { dmId: 'same-delivery' });
  insert(h.home, 'home-window', 'assistant', 'already-reply-at-home', { replyPairId: 'same-reply', caller: 'dm:home' });
  backfill(h.home);
  insert(h.peer, 'member-window', 'user', 'stale-local-copy', { dmId: 'same-delivery' });
  insert(h.peer, 'member-window', 'assistant', 'stale-local-reply', { replyPairId: 'same-reply', caller: 'dm' });
  insert(h.peer, 'member-window', 'user', 'not-yet-at-home', { dmId: 'only-on-member' });
  backfill(h.peer);
  await h.move.run();
  assert.equal(h.selection.moveProgress('local').status, 'done');
  assert.deepEqual(homeRows(h.home).map(row => row.content), ['already-at-home', 'already-reply-at-home', 'not-yet-at-home']);
  assert.equal(backups(h.peer).length, 3);
  assert.equal(localRows(h.peer).length, 0);
});

test('a backup transaction failure leaves all original messages, origins and zero backups or tombstones', async t => {
  const h = await connected(t);
  insert(h.peer, 'member-window', 'user', 'first-backup');
  const second = insert(h.peer, 'member-window', 'user', 'second-backup');
  backfill(h.peer);
  const before = localRows(h.peer);
  const manifest = (await h.peer.request('POST', '/api/archive-move/export', {})).body.windows[0];
  h.peer.ctx.store.db.exec(`CREATE TEMP TRIGGER fail_second_backup BEFORE INSERT ON conversation_moved_messages
    WHEN NEW.source_id = ${second} BEGIN SELECT RAISE(ABORT, 'fixture backup failure'); END`);
  const response = await h.peer.request('POST', '/api/archive-move/commit', manifest);
  assert.equal(response.status, 500);
  assert.deepEqual(localRows(h.peer), before);
  assert.equal(backups(h.peer).length, 0);
  assert.equal(h.peer.ctx.store.db.prepare('SELECT COUNT(*) n FROM conversation_moved_sources').get().n, 0);
  assert.equal(h.peer.ctx.store.db.prepare('SELECT COUNT(*) n FROM conversation_message_origins').get().n, 2);
});

test('old jsonl backfill after reopening cannot restore moved raw text or bind it to a reused id', async t => {
  const { open } = require('../src/db');
  const ConversationRepository = require('../src/lib/ConversationRepository');
  const ConversationArchive = require('../kit/core/conversationArchive/ConversationArchive');
  const conversationScope = require('../kit/core/conversationArchive/conversationScope');
  const h = await connected(t);
  insert(h.peer, 'member-window', 'system', 'keep-first-id');
  insert(h.peer, 'member-window', 'user', 'old-jsonl-original');
  backfill(h.peer);
  const window = h.peer.ctx.manager.get('member-window'), scope = conversationScope(window);
  const old = h.peer.ctx.conversationArchive.repository.entries(scope);
  const file = h.peer.ctx.conversationArchive.fileFor(scope.workspaceId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, old.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  await h.move.run();
  assert.equal(backups(h.peer).length, 1);
  const replacement = insert(h.peer, 'member-window', 'user', 'new-id-reuse-proof');
  assert.equal(replacement, old[0].messageId);
  const reopened = open(path.join(h.peer.root, 'store.db'));
  h.peer.onClose(() => reopened.close());
  const archive = new ConversationArchive({ directory: path.join(h.peer.root, 'archive'),
    repository: new ConversationRepository(reopened), getOrigins: () => [window], onReport: () => {} });
  assert.throws(() => archive.sourceFor(window), error => error.code === 'archive_not_ready');
  assert.equal(archive.backfill(runDailyBackup({ db: reopened.db, dbPath: path.join(h.peer.root, 'store.db') })).ready, true);
  assert.deepEqual(localRows(h.peer).map(row => row.content), ['keep-first-id', 'new-id-reuse-proof']);
  assert.deepEqual(archive.exportFor(window).map(entry => entry.content), ['new-id-reuse-proof']);
  assert.deepEqual(archive.repository.archiveMessageIds(old, scope), [null]);
  assert.equal(backups(h.peer).length, 1);
});

test('home import validates every target before writing and ignores supplied scope fields', async t => {
  const conversationScope = require('../kit/core/conversationArchive/conversationScope');
  const h = await connected(t);
  insert(h.peer, 'member-window', 'user', 'scope-proof');
  backfill(h.peer);
  const page = (await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 })).body;
  const forged = { ...page.rows[0], partition: 'forged-partition', workspaceId: 'forged-workspace' };
  const bad = await h.home.request('POST', '/api/archive-move/import', { device: page.device,
    rows: [forged, { ...forged, homeIdentityId: 'not-in-roster' }] });
  assert.equal(bad.status, 409); assert.equal(bad.body.code, 'not_registered');
  assert.equal(homeRows(h.home).length, 0); assert.equal(backups(h.peer).length, 0);
  const accepted = await h.home.request('POST', '/api/archive-move/import', { device: page.device,
    partition: 'forged-partition', workspaceId: 'forged-workspace', rows: [forged] });
  assert.deepEqual(accepted.body, { imported: 1, duplicate: 0 });
  const scope = conversationScope(h.home.ctx.manager.get('home-window'));
  const entries = h.home.ctx.conversationArchive.repository.entries(scope);
  assert.deepEqual(entries.map(entry => entry.content), ['scope-proof']);
  assert.equal(h.home.ctx.conversationArchive.repository.entries({ partition: 'forged-partition', workspaceId: 'forged-workspace' }).length, 0);
});

test('a window whose name the home already uses is skipped; renaming it at home lets the retry finish the device', async t => {
  const homeRoster = require('../src/lib/homeRoster');
  const h = await connected(t, {
    home: {
      workspaces: [{ id: 'home-seat', displayName: '主窗鼠',
        homeIdentity: { id: 'home-mouse', name: '主窗鼠', aliases: [] } }],
      agents: [{ id: 'home-main', displayName: '主窗', workspace: 'home-seat',
        transport: 'local', runner: 'exec', exec: { command: process.execPath }, localMcp: false }],
    },
    member: {
      agentsFirst: true,
      workspaces: [{ id: 'clash-seat', displayName: '撞名鼠',
        homeIdentity: { id: 'mouse-clash', name: '撞名鼠', aliases: [] } }],
      agents: [{ id: 'member-clash', displayName: '主窗', workspace: 'clash-seat',
        transport: 'local', runner: 'exec', exec: { command: process.execPath }, localMcp: false,
        homeIdentity: { id: 'home-clash', name: '撞名窗', aliases: [] } }],
    },
  });
  insert(h.peer, 'member-clash', 'user', 'clash-original');
  insert(h.peer, 'member-window', 'user', 'normal-original');
  backfill(h.peer);
  const homeContents = () => h.home.ctx.store.db.prepare('SELECT content FROM messages ORDER BY id').all().map(row => row.content);
  const clashLocal = () => h.peer.ctx.store.db.prepare('SELECT content FROM messages WHERE channel = ?').all('dm-member-clash').map(row => row.content);
  const backedUp = () => backups(h.peer).map(row => JSON.parse(row.message_json).content);
  await h.move.run();
  assert.deepEqual(homeContents(), ['normal-original'], 'the window behind the refused one still reached home');
  assert.deepEqual(clashLocal(), ['clash-original'], 'the refused window kept every original');
  assert.deepEqual(backedUp(), ['normal-original']);
  const partial = h.selection.moveProgress('local');
  assert.equal(partial.status, 'partial');
  assert.deepEqual(partial.windows, [{ windowId: 'member-clash', name: '主窗', reason: 'not_registered' }]);
  assert.equal(h.home.ctx.manager.get('home-clash'), null);
  h.home.ctx.manager.rename('home-main', { ...h.home.ctx.manager.get('home-main'), displayName: '主窗改名' });
  h.peer.ctx.homeBridge.rosterPush.reset();
  await h.peer.ctx.homeBridge.rosterPush.push(h.peer.ctx.homeBridge.controller,
    h.peer.ctx.manager.list(), homeRoster);
  const deadline = Date.now() + 5000;
  while (!h.home.ctx.manager.get('home-clash')) {
    assert.ok(Date.now() < deadline, 'waiting for the renamed home window to free the name');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await h.move.retry();
  assert.equal(h.selection.moveProgress('local').status, 'done');
  assert.deepEqual(homeContents(), ['normal-original', 'clash-original']);
  assert.deepEqual(clashLocal(), []);
  assert.deepEqual(backedUp(), ['normal-original', 'clash-original']);
});
