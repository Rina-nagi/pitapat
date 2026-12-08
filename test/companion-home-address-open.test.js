'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rig } = require('./fixtures/companion-home-address-rig.cjs');
const { validateAgents } = require('../src/config');

async function ready(t, name = 'Moon') {
  const h = await rig(t);
  const made = await h.workspace(name);
  assert.equal(made.status, 201);
  const workspace = made.body.workspace;
  assert.equal((await h.member.call('PATCH', `/api/workspaces/${workspace.id}`, { companion: true })).status, 200);
  const first = await h.open(workspace.id);
  assert.equal(first.status, 201);
  return { ...h, workspace, first: first.body.id };
}

test('home-address open: second companion main has a derived valid address and empty aliases', async t => {
  const h = await ready(t);
  const second = await h.open(h.workspace.id);
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const stored = h.stored();
  const first = stored.agents.find(row => row.id === h.first);
  const next = stored.agents.find(row => row.id === second.body.id);
  assert.equal(first.homeIdentity.id, h.workspace.homeIdentity.id);
  assert.notEqual(next.homeIdentity.id, first.homeIdentity.id);
  assert.match(next.homeIdentity.id, /-m[0-9a-f]{8}$/);
  assert.deepEqual(next.homeIdentity.aliases, []);
  assert.deepEqual(validateAgents(stored.agents, stored.workspaces).errors, []);
  assert.equal(h.member.ctx.manager.get(next.id).workspaceIdentity.id, h.workspace.homeIdentity.id);
});

test('home-address open: a new main reclaims the base address after its old owner closes', async t => {
  const h = await ready(t);
  const second = await h.open(h.workspace.id);
  assert.equal(second.status, 201);
  const before = h.stored().agents.find(row => row.id === second.body.id).homeIdentity;
  assert.equal((await h.member.call('POST', `/api/agents/${h.first}/archive`, {})).status, 200);
  const third = await h.open(h.workspace.id);
  assert.equal(third.status, 201, JSON.stringify(third.body));
  const stored = h.stored();
  assert.equal(stored.agents.find(row => row.id === third.body.id).homeIdentity.id, h.workspace.homeIdentity.id);
  assert.deepEqual(stored.agents.find(row => row.id === second.body.id).homeIdentity, before);
  assert.deepEqual(validateAgents(stored.agents, stored.workspaces).errors, []);
});

test('home-address open: a 64-character workspace address still opens a second valid main', async t => {
  const h = await ready(t, 'a'.repeat(64));
  assert.equal(h.workspace.homeIdentity.id.length, 64);
  const second = await h.open(h.workspace.id);
  assert.equal(second.status, 201, JSON.stringify(second.body));
  const stored = h.stored();
  const address = stored.agents.find(row => row.id === second.body.id).homeIdentity.id;
  assert.ok(address.length <= 64);
  assert.match(address, /^[a-z][a-z0-9_-]{0,63}$/);
  assert.deepEqual(validateAgents(stored.agents, stored.workspaces).errors, []);
});
