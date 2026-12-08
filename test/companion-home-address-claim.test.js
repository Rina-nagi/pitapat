'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rig, companionRoster } = require('./fixtures/companion-home-address-rig.cjs');
const { validateAgents } = require('../src/config');

test('home-address claim: member startup assigns both previously addressless companion mains', async t => {
  const roster = companionRoster({ addressed: false });
  assert.ok(roster.agents.every(row => !row.homeIdentity));
  const h = await rig(t, { roster });
  const stored = h.stored(), identity = stored.workspaces[0].homeIdentity;
  assert.equal(stored.agents[0].homeIdentity.id, identity.id);
  assert.notEqual(stored.agents[1].homeIdentity.id, identity.id);
  assert.deepEqual(stored.agents[1].homeIdentity.aliases, []);
  assert.deepEqual(validateAgents(stored.agents, stored.workspaces).errors, []);
  assert.deepEqual((await h.member.call('GET', '/api/roster')).body.roster.map(row => row.id),
    stored.agents.map(row => row.homeIdentity.id));
});

test('home-address claim: settings claim assigns both mains in roster order', async t => {
  const roster = companionRoster({ addressed: false });
  const identity = { id: 'claimed-a', name: 'Mouse A', aliases: [] };
  roster.workspaces[0].homeIdentity = identity;
  const h = await rig(t, { roster });
  assert.ok(h.stored().agents.every(row => !row.homeIdentity));
  const result = await h.member.call('PATCH', '/api/agents/a1/settings', { homeIdentity: identity });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const stored = h.stored();
  assert.equal(stored.agents[0].homeIdentity.id, identity.id);
  assert.match(stored.agents[1].homeIdentity.id, /^claimed-a-m/);
  assert.deepEqual(stored.agents[1].homeIdentity.aliases, []);
  assert.deepEqual(validateAgents(stored.agents, stored.workspaces).errors, []);
  assert.deepEqual((await h.member.call('GET', '/api/roster')).body.roster.map(row => row.id),
    stored.agents.map(row => row.homeIdentity.id));
});

test('home-address claim: locked workspace still rejects companion PATCH without changing the roster', async t => {
  const h = await rig(t, { roster: { workspaces: [{ id: 'locked', displayName: 'Locked', companion: false,
    mouse: { displayName: 'Locked mouse', runner: 'pi', permissions: 'never', localMcp: false,
      pi: { provider: 'fixture', model: 'fixture', extensions: [], args: [] } } }], agents: [] } });
  const initial = h.stored();
  assert.equal((await h.member.call('PATCH', '/api/workspaces/locked', { companion: false, displayName: 'Control' })).status, 200);
  assert.notDeepEqual(h.stored(), initial);
  const before = h.stored();
  const result = await h.member.call('PATCH', '/api/workspaces/locked', { companion: true });
  assert.equal(result.status, 409);
  assert.deepEqual(h.stored(), before);
  assert.equal((await h.listed())[0].companion, false);
});
