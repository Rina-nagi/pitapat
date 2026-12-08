'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rig, until } = require('./fixtures/companion-home-address-rig.cjs');
const homeRoster = require('../src/lib/homeRoster');

async function twoMains(t) {
  const h = await rig(t);
  assert.equal(h.issued.status, 200);
  assert.equal((await h.home.call('POST', '/api/group/roster', { device: 'unauthorized', entries: [] }, { token: null })).status, 401);
  const made = await h.workspace();
  assert.equal(made.status, 201);
  const workspace = made.body.workspace;
  assert.equal((await h.member.call('PATCH', `/api/workspaces/${workspace.id}`, { companion: true })).status, 200);
  for (let i = 0; i < 2; i++) {
    const opened = await h.member.call('POST', `/api/workspaces/${workspace.id}/windows`, {
      displayName: 'Same main', runner: 'pi', pi: { command: ['fixture-pi'], provider: 'fixture', model: 'fixture', extensions: [], args: [] },
      permissions: 'never', localMcp: false, kimiCu: false, idleShutdown: false,
    });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
  }
  assert.ok(h.bridge.connected, 'member bridge still connected before the roster push');
  h.bridge.rosterPush.reset();
  await h.bridge.rosterPush.push(h.bridge.controller, h.member.ctx.manager.list(), homeRoster);
  return { ...h, entries: homeRoster(h.member.ctx.manager.list()).map(({ window, ...row }) => row) };
}

test('home-address push: same-mouse same-name mains both register; duplicate address is still taken', async t => {
  const h = await twoMains(t);
  const pushed = await h.push();
  assert.equal(pushed.status, 200);
  assert.deepEqual(pushed.body.rejected, [], 'second same-name main must register, not be taken');
  await until(() => h.entries.every(row => h.home.ctx.manager.get(row.id)), 'both real member rows arrive home');
  const roster = await h.home.call('GET', '/api/roster?group=app');
  assert.equal(roster.status, 200);
  const expected = h.entries.map(row => row.id);
  assert.deepEqual(roster.body.roster.filter(row => expected.includes(row.id)).map(row => row.id), expected,
    'second same-name main must register, not be taken');
  const duplicate = await h.push([h.entries[0], { ...h.entries[1], id: h.entries[0].id }]);
  assert.equal(duplicate.status, 200);
  assert.deepEqual(duplicate.body.accepted, [h.entries[0].id]);
  assert.equal(duplicate.body.rejected[0].reason, 'taken');
});

test('home-address push: same-mouse main plus same-name side still rejects the second row', async t => {
  const h = await twoMains(t);
  assert.deepEqual((await h.push()).body.rejected, []);
  const pushed = await h.push([h.entries[0], { ...h.entries[1], kind: 'side', thread: 'fixture-thread' }]);
  assert.equal(pushed.status, 200);
  assert.deepEqual(pushed.body.accepted, [h.entries[0].id]);
  assert.deepEqual(pushed.body.rejected.map(row => [row.id, row.reason, row.clash]),
    [[h.entries[1].id, 'taken', 'Same main']]);
});

test('home-address push: same-name mains belonging to different mice still reject the second row', async t => {
  const h = await twoMains(t);
  assert.deepEqual((await h.push()).body.rejected, []);
  const pushed = await h.push([h.entries[0], { ...h.entries[1], mouse: 'other-mouse', mouseName: 'Other mouse' }]);
  assert.equal(pushed.status, 200);
  assert.deepEqual(pushed.body.accepted, [h.entries[0].id]);
  assert.deepEqual(pushed.body.rejected.map(row => [row.id, row.reason, row.clash]),
    [[h.entries[1].id, 'taken', 'Same main']]);
});
