'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rig } = require('./fixtures/companion-home-address-rig.cjs');

test('home-address switch: companion off still refuses a second addressed main', async t => {
  const h = await rig(t);
  const created = await h.workspace();
  assert.equal(created.status, 201);
  const workspace = created.body.workspace;
  const empty = h.stored();
  assert.equal((await h.open(workspace.id)).status, 201);
  assert.notDeepEqual(h.stored(), empty, 'the same opening endpoint writes a permitted first main');
  const before = h.stored();
  assert.equal((await h.open(workspace.id)).status, 409);
  assert.deepEqual(h.stored(), before);
});

test('home-address switch: PATCH enables an addressed companion workspace and its second main', async t => {
  const h = await rig(t);
  const created = await h.workspace();
  assert.equal(created.status, 201);
  const workspace = created.body.workspace;
  assert.equal((await h.open(workspace.id)).status, 201);
  assert.equal((await h.open(workspace.id)).status, 409);
  const patched = await h.member.call('PATCH', `/api/workspaces/${workspace.id}`, { companion: true });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal((await h.member.call('GET', '/api/workspaces')).body.workspaces.find(row => row.id === workspace.id).companion, true);
  const opened = await h.open(workspace.id);
  assert.equal(opened.status, 201);
  assert.equal(new Set(h.stored().agents.map(row => row.homeIdentity.id)).size, 2);
});
