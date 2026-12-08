'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rig, companionRoster } = require('./fixtures/companion-home-address-rig.cjs');
const { validateAgents } = require('../src/config');

for (const id of ['Main-2', '主窗二']) {
  test(`home-address legacy startup: ${id} receives a valid distinct address`, async t => {
    const roster = companionRoster({ addressed: false });
    roster.agents[1].id = id;
    const h = await rig(t, { roster });
    const stored = h.stored();
    const identity = stored.workspaces[0].homeIdentity;
    assert.ok(identity);
    assert.equal(stored.agents[0].homeIdentity.id, identity.id);
    const second = stored.agents[1].homeIdentity;
    assert.match(second.id, /^[a-z][a-z0-9_-]{0,63}$/);
    assert.notEqual(second.id, identity.id);
    assert.deepEqual(second.aliases, []);
    assert.deepEqual(validateAgents(stored.agents, stored.workspaces).errors, []);
    const publicRoster = await h.member.call('GET', '/api/roster');
    assert.equal(publicRoster.status, 200);
    assert.deepEqual(publicRoster.body.roster.map(row => row.id), stored.agents.map(row => row.homeIdentity.id));
  });
}
