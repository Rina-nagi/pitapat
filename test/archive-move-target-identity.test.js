'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { connected, insert, backfill } = require('./archive-move-fixture.cjs');
const conversationScope = require('../kit/core/conversationArchive/conversationScope');

const home = {
  workspaces: [{ id: 'local-seat', displayName: '本机鼠' }],
  agents: [{ id: 'local-window', displayName: '本机窗', workspace: 'local-seat', transport: 'local',
    runner: 'exec', exec: { command: process.execPath }, localMcp: false,
    homeIdentity: { id: 'local-window', name: '本机窗', aliases: [] } }],
};

test('已登记远端原话与工作区接收不依赖新家的本机台号文件', async t => {
  const h = await connected(t, { home });
  insert(h.home, 'local-window', 'user', 'B 原有的一句');
  backfill(h.home);
  const repository = h.home.ctx.conversationArchive.repository;
  const local = conversationScope(h.home.ctx.manager.get('local-window'));
  const original = repository.entries(local);
  assert.deepEqual(original.map(row => row.content), ['B 原有的一句']);
  for (const text of ['远端对照', '远端后台接收', '远端设备接收']) insert(h.peer, 'member-window', 'user', text);
  backfill(h.peer);
  const exported = await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 });
  assert.equal(exported.status, 200);
  const { device, rows } = exported.body;
  const route = '/api/archive-move/import';
  const control = await h.home.request('POST', route, { device, rows: [rows[0]] });
  assert.equal(control.status, 200);
  assert.deepEqual(control.body, { imported: 1, duplicate: 0 });
  fs.writeFileSync(path.join(h.home.root, 'machine-id'), 'broken\n');
  for (const [index, kind] of [[1, 'server'], [2, 'device']]) await t.test(kind, async () => {
    const body = { ...(kind === 'server' ? { device } : {}), rows: [rows[index]] };
    const accepted = await h.home.request('POST', route, body, kind === 'server' ? h.home.token : h.deviceKey);
    assert.equal(accepted.status, 200, `${kind}已登记远端原话接收不读本机台号`);
    assert.deepEqual(accepted.body, { imported: 1, duplicate: 0 });
  });
  await t.test('workspace', async () => {
    const scope = conversationScope(h.home.ctx.manager.get('home-window'));
    const target = await h.home.request('POST', '/api/home-move/custody/target', { device, workspaceId: scope.workspaceId });
    assert.equal(target.status, 200, '已登记远端工作区接收不读本机台号');
    assert.deepEqual(target.body, { windowId: 'home-window', device });
  });
  const remote = conversationScope(h.home.ctx.manager.get('home-window'));
  assert.deepEqual(repository.entries(remote).map(row => row.content), ['远端对照', '远端后台接收', '远端设备接收']);
  assert.deepEqual(repository.entries(local), original, '本机原话仍从原范围读回，未增写');
});

test('同一原话入口仍核本机身份，设备不能落本机，台号坏时不写本机', async t => {
  const h = await connected(t, { home });
  for (const text of ['本机正常接收', '本机应拒绝']) insert(h.peer, 'member-window', 'user', text);
  backfill(h.peer);
  const exported = await h.peer.request('POST', '/api/archive-move/export', { windowId: 'member-window', after: 0 });
  assert.equal(exported.status, 200);
  const identity = await h.home.request('POST', '/api/archive-move/export', { identityOnly: true });
  assert.equal(identity.status, 200);
  const rows = exported.body.rows.map(line => ({ ...line, homeIdentityId: 'local-window' }));
  const device = identity.body.device, route = '/api/archive-move/import';
  const control = await h.home.request('POST', route, { device, rows: [rows[0]] });
  assert.equal(control.status, 200);
  const scope = conversationScope(h.home.ctx.manager.get('local-window'));
  const repository = h.home.ctx.conversationArchive.repository;
  const original = repository.entries(scope);
  assert.deepEqual(original.map(row => row.content), ['本机正常接收']);
  const forged = await h.home.request('POST', route, { device, rows: [rows[1]] }, h.deviceKey);
  assert.equal(forged.status, 409, '设备自报本机仍拒绝');
  const wrongDevice = await h.home.request('POST', route, { device: exported.body.device, rows: [rows[1]] });
  assert.equal(wrongDevice.status, 409, '远端台号不能写本机窗');
  const remoteKey = await h.home.request('POST', route, { rows: [rows[1]] }, h.deviceKey);
  assert.equal(remoteKey.status, 409, '正常远端设备钥匙也不能落本机');
  fs.writeFileSync(path.join(h.home.root, 'machine-id'), 'broken\n');
  const broken = await h.home.request('POST', route, { device, rows: [rows[1]] });
  assert.equal(broken.status, 500, '本机台号损坏必须报错');
  assert.equal(broken.body.code, 'archive_move_failed');
  assert.deepEqual(repository.entries(scope), original, '失败和被拒时本机原话均未增写');
});
