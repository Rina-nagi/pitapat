'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rig, companionRoster } = require('./fixtures/companion-home-address-rig.cjs');
const { validateAgents } = require('../src/config');

for (const id of ['Main-2', '主窗二']) {
  test(`home-address legacy claim: ${id} receives a valid distinct address`, async t => {
    const roster = companionRoster({ addressed: false });
    roster.agents[1].id = id;
    const identity = { id: 'moon', name: 'Mouse A', aliases: [] };
    roster.workspaces[0].homeIdentity = identity;
    const h = await rig(t, { roster });
    assert.ok(h.stored().agents.every(row => !row.homeIdentity));
    const result = await h.member.call('PATCH', '/api/agents/a1/settings', { homeIdentity: identity });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const stored = h.stored();
    assert.equal(stored.agents[0].homeIdentity.id, identity.id);
    assert.match(stored.agents[1].homeIdentity.id, /^[a-z][a-z0-9_-]{0,63}$/);
    assert.notEqual(stored.agents[1].homeIdentity.id, identity.id);
    assert.deepEqual(stored.agents[1].homeIdentity.aliases, []);
    assert.deepEqual(validateAgents(stored.agents, stored.workspaces).errors, []);
    const publicRoster = await h.member.call('GET', '/api/roster');
    assert.equal(publicRoster.status, 200);
    assert.deepEqual(publicRoster.body.roster.map(row => row.id), stored.agents.map(row => row.homeIdentity.id));
  });
}

test('home-address reclaim: existing addresses survive claiming a different workspace identity', async t => {
  const h = await rig(t, { roster: companionRoster() });
  const before = h.stored().agents.map(row => row.homeIdentity);
  const identity = { id: 'reclaimed-a', name: 'Mouse A', aliases: [] };
  const result = await h.member.call('PATCH', '/api/agents/a1/settings', { homeIdentity: identity });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const stored = h.stored();
  assert.deepEqual(stored.workspaces[0].homeIdentity, identity);
  assert.deepEqual(stored.agents.map(row => row.homeIdentity), before);
  assert.deepEqual(validateAgents(stored.agents, stored.workspaces).errors, []);
  const publicRoster = await h.member.call('GET', '/api/roster');
  assert.equal(publicRoster.status, 200);
  assert.deepEqual(publicRoster.body.roster.map(row => row.id), before.map(row => row.id));
});
