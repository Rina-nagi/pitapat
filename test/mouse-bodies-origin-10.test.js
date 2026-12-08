'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { originHome, archivedOrigin, pendingOrigin, originSnapshot, originRegistration, originChange,
  originProcess, MOUSE } = require('./mouse-bodies-fixture.cjs');

const request = { mouse: MOUSE, workspaceId: 'origin-local', device: 'device-a' };
const exportAll = require('./conversation-export-fixture.cjs');
const exported = server => exportAll(server.call, '/api/workspaces/origin-local/conversation-export');

test('origin: deleted unclaimed window originals are backed up and never refilled after a real restart', async t => {
  const h = await archivedOrigin(t), originalFile = fs.readFileSync(h.localArchiveFile, 'utf8');
  const first = await originProcess(t, h);
  assert.equal((await exported(first)).body.entries.length, 2, '同一旧档在迁移前确实能回填和导出');
  const changed = await first.call('POST', '/api/mouse-bodies/origin', request);
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  const db = new DatabaseSync(h.ctx.config.dbPath, { readOnly: true });
  t.after(() => db.close());
  const backups = db.prepare('SELECT message_json FROM conversation_moved_messages ORDER BY backup_id').all();
  assert.deepEqual(backups.map(row => JSON.parse(row.message_json)), h.localRows.map(row => ({ ...row })));
  const before = await exported(first);
  assert.equal(before.body.entries.length, 3);
  assert.ok(before.body.entries.every(row => row.content.startsWith('来源独有的原话')));
  await first.stop();
  const second = await originProcess(t, h);
  assert.deepEqual((await exported(second)).body.entries, before.body.entries);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE channel = ?').get('dm-local-origin').n, 0);
  assert.equal(fs.readFileSync(h.localArchiveFile, 'utf8'), originalFile);
});

test('origin: pending startup restores an existing previous registration when another mouse claims the target', async t => {
  const h = await originHome(t, { registered: true }), registration = originRegistration(h);
  await pendingOrigin(h);
  const before = h.snapshot();
  assert.equal((await h.claimIdentity('other-mouse')).status, 200);
  const server = await originProcess(t, h);
  assert.match(server.output().stdout + server.output().stderr, /原身迁移启动补做停止：.*认领/);
  const db = new DatabaseSync(h.ctx.config.dbPath, { readOnly: true });
  try {
    assert.deepEqual(originSnapshot(db), before);
    assert.equal(originChange(db), null);
    assert.equal(originRegistration(h), registration);
  } finally { db.close(); }
  const add = await server.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'device-b' });
  assert.equal(add.status, 200, JSON.stringify(add.body));
});

test('origin: pending startup removes a registration that did not exist before the failed change', async t => {
  const h = await originHome(t);
  assert.equal(originRegistration(h), null);
  await pendingOrigin(h);
  const before = h.snapshot();
  assert.equal((await h.claimIdentity('other-mouse')).status, 200);
  const server = await originProcess(t, h);
  assert.match(server.output().stdout + server.output().stderr, /原身迁移启动补做停止：.*认领/);
  const db = new DatabaseSync(h.ctx.config.dbPath, { readOnly: true });
  try {
    assert.deepEqual(originSnapshot(db), before);
    assert.equal(originChange(db), null);
    assert.deepEqual(JSON.parse(originRegistration(h)).mice, []);
  } finally { db.close(); }
  const add = await server.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: 'device-b' });
  assert.equal(add.status, 200, JSON.stringify(add.body));
});
