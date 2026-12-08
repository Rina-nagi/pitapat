'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { originHome, home, MOUSE, BODY, ORIGIN } = require('./mouse-bodies-fixture.cjs');
const scopeOf = require('../kit/core/conversationArchive/conversationScope');

test('origin: source legacy archives refill successfully after scope replacement without duplication', async t => {
  const h = await originHome(t);
  const file = h.sourceFile(), old = fs.readFileSync(file, 'utf8');
  assert.equal(h.archive.backfill({ created: true }).ready, true, '换之前同一份原生旧档可成功回填');
  const imports = h.db.prepare('SELECT * FROM conversation_archive_imports ORDER BY source_id').all();
  assert.equal((await h.swap()).status, 200);
  assert.equal(h.archive.backfill({ created: true }).ready, true);
  assert.deepEqual(h.db.prepare('SELECT * FROM conversation_archive_imports ORDER BY source_id').all(), imports);
  assert.equal(fs.readFileSync(file, 'utf8'), old);
  assert.equal(h.archive.repository.entries(h.sourceScope).length, 0);
  const exported = await h.exportLocal();
  assert.equal(exported.body.entries.length, 3);
  assert.equal(new Set(exported.body.entries.map(row => row.messageId)).size, 3);
});

test('origin: adding a body immediately redirects already accepted windows and new writes', async t => {
  const h = await home(t, 'member');
  const entry = { ...BODY, name: 'B先前的独立窗', mouseName: 'B先前的鼠', mouseAliases: [] };
  assert.deepEqual((await h.push('device-b', [entry])).body.accepted, [entry.id]);
  const before = scopeOf(h.ctx.manager.get(entry.id));
  assert.notDeepEqual(before, scopeOf(h.ctx.manager.get(ORIGIN.id)), '正对照：原来确是B独立范围');
  assert.equal((await h.add()).status, 200);
  assert.deepEqual(scopeOf(h.ctx.manager.get(entry.id)), scopeOf(h.ctx.manager.get(ORIGIN.id)));
  assert.equal((await h.call('POST', `/api/agent/${entry.id}/chat`, { message: '登记后立即写的新原话' })).status, 200);
  const row = h.ctx.store.db.prepare(`SELECT o.* FROM conversation_message_origins o JOIN messages m ON m.id = o.message_id
    WHERE m.content = ?`).get('登记后立即写的新原话');
  assert.equal(row.workspace_id, MOUSE);
  assert.equal(row.partition, scopeOf(h.ctx.manager.get(ORIGIN.id)).partition);
  assert.equal(h.ctx.conversationArchive.repository.entries(before).length, 0);
});

test('origin: only a backend token can use the strict replacement request schema', async t => {
  const h = await originHome(t), request = { mouse: MOUSE, workspaceId: 'origin-local', device: 'device-a' };
  const before = h.snapshot();
  assert.equal((await h.swap(request, { token: null })).status, 401);
  assert.equal((await h.swap(request, { token: h.a.key })).status, 403);
  const scoped = h.ctx.scopedTokens.create('local-origin');
  assert.equal((await h.swap(request, { token: scoped })).status, 403);
  assert.equal((await h.swap({ ...request, extra: true })).status, 400);
  assert.deepEqual(h.snapshot(), before);
  assert.equal((await h.swap(request)).status, 200, '正对照：后台令牌和正确schema确能到达迁移');
});
