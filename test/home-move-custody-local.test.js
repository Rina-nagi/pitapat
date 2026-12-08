'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { family } = require('./home-move-fixture.cjs');
const { seed, entry, liveMemory } = require('./memory-move-fixture.cjs');
const conversationScope = require('../kit/core/conversationArchive/conversationScope');
const HubCustodyMove = require('../desktop/main/HubCustodyMove');

async function storedForB(h, windowId, workspaceId) {
  const identity = await h.home.request('POST', '/api/archive-move/export', { identityOnly: true });
  assert.equal(identity.status, 200);
  const device = identity.body.device;
  const scope = { partition: createHash('sha256').update(device).digest('hex'), workspaceId };
  const window = { id: windowId, displayName: 'B自己的窗', conversationScope: scope };
  const id = Number(h.peer.ctx.store.msg.insert.run(`dm-${windowId}`, 'user', 'B 当成员时说的一句',
    '2026-01-01T00:00:00.000Z', '{}').lastInsertRowid);
  h.peer.ctx.conversationArchive.record(h.peer.ctx.store.db.prepare('SELECT * FROM messages WHERE id = ?').get(id), window);
  seed(liveMemory(h.peer), scope, entry(1));
  return { device, scope };
}

function custody(h) { return new HubCustodyMove(h.move, 'local', 'home', h.move.generation); }

test('B 本机那扇收到 A 存的原话和记忆，设备钥匙自报 B 不写，B 原件和内部范围不变', async t => {
  const h = await family(t, { home: {
    workspaces: [{ id: 'b-seat', displayName: 'B鼠', homeIdentity: { id: 'b-mouse', name: 'B鼠', aliases: [] } }],
    agents: [{ id: 'b-own', displayName: 'B自己的窗', workspace: 'b-seat', transport: 'local', runner: 'exec',
      exec: { command: process.execPath }, localMcp: false, homeIdentity: { id: 'b-own', name: 'B自己的窗', aliases: [] } }],
  } });
  const { device, scope } = await storedForB(h, 'b-own', 'b-mouse');
  const local = conversationScope(h.home.ctx.manager.get('b-own'));
  assert.deepEqual(local, { partition: '', workspaceId: 'b-seat' });
  seed(liveMemory(h.home), local, entry(3));
  const original = liveMemory(h.home).list(local);
  const exported = await h.peer.request('POST', '/api/home-move/custody/export',
    { kind: 'archive', device, scope: { ...scope, windowId: 'b-own' }, after: 0 });
  assert.equal(exported.status, 200);
  let failed;
  try { await custody(h).run(); } catch (error) { failed = error; }
  assert.equal(failed, undefined, 'B 本机那扇收到 A 存的原话和记忆');
  await custody(h).run();
  const originals = h.home.ctx.conversationArchive.repository.entries(local);
  assert.deepEqual(originals.map(row => row.content), ['B 当成员时说的一句'], 'B 本机那扇收到 A 存的原话和记忆');
  assert.equal(originals[0].at, '2026-01-01T00:00:00.000Z');
  const listed = await h.home.request('GET', '/api/workspaces/b-seat/memory');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.entries.length, 2, 'B 本机那扇收到 A 存的原话和记忆');
  assert.ok(listed.body.entries.some(row => row.content === entry(1).content));
  assert.deepEqual(liveMemory(h.home).list(local).filter(row => row.id === original[0].id), original, 'B 原有记忆不改');
  assert.equal(h.home.ctx.conversationArchive.repository.entries(scope).length, 0, '不写回 B 的远端分区');
  assert.equal(liveMemory(h.home).list(scope).length, 0);
  assert.equal(h.peer.ctx.conversationArchive.repository.entries(scope).length, 0);
  assert.equal(liveMemory(h.peer).list(scope).length, 0);
  const refused = await h.home.request('POST', '/api/archive-move/import', { device, rows: exported.body.rows }, h.deviceKey);
  assert.equal(refused.status, 409, '设备钥匙带 body.device=B 仍然409');
  assert.equal(h.home.ctx.conversationArchive.repository.entries(local).length, 1, '拒绝时不增写');
});

test('B 本机没有对应窗：保留 A 并记终止原因，代存类不再 blocked 重试', async t => {
  const h = await family(t), { scope } = await storedForB(h, 'missing-b-window', 'missing-b-mouse');
  h.selection.recordMove('local', { homeDeviceId: 'home', configFingerprint: 'joined-family', categories: {
    archive: { status: 'done' }, memory: { status: 'done' }, board: { status: 'done' }, group: { status: 'done' },
  } });
  await h.move.run();
  assert.deepEqual(h.selection.moveProgress('local').categories.custody, { status: 'done', reason: 'local_window_missing' });
  assert.equal(h.peer.ctx.conversationArchive.repository.entries(scope).length, 1);
  assert.equal(liveMemory(h.peer).list(scope).length, 1);
  assert.equal(h.home.ctx.store.db.prepare('SELECT COUNT(*) n FROM memory_entries').get().n, 0);
  assert.equal(h.selection.archiveMoveFor('local').status, 'done');
  const calls = h.calls.length;
  await h.move.run();
  assert.equal(h.calls.length, calls, '不是每轮自动再试这个不会出现的本机窗');
  assert.ok(h.warnings.some(text => /2 份.*没有对应窗口.*不再自动重试/.test(text)));
});
