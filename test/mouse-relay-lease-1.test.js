'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const HomeHeartbeat = require('../src/lib/HomeHeartbeat');
const { boot } = require('./routes-helpers.cjs');
const { relayRig, direct, untilDone } = require('./fixtures/mouse-relay-rig.cjs');

function heartbeat(t, h, member) {
  const beat = new HomeHeartbeat({ manager: member.ctx.manager, delivery: member.bridge?.delivery, directory: member.dir,
    config: { enabled: true, schedule: { [h.mouse]: [9, 10] }, template: 'LEASE-HEARTBEAT' } });
  t.after(() => beat.destroy());
  beat.start();
  return beat;
}

test('member expires before home, no phase wakes both sides, and returning stale member is reconciled to stopped', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 4, 9, 58, 30).getTime() });
  t.after(() => t.mock.timers.reset());
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'ACTIVE-BEFORE-OFFLINE');
  await h.reply('b1');
  const home = heartbeat(t, h, h.home), member = heartbeat(t, h, h.body);
  await member.refreshing;
  await untilDone(() => h.prompts.some(row => row.id === 'b1' && row.text.includes('LEASE-HEARTBEAT')), 'online active member reads scheduled heartbeat');
  await h.reply('b1');
  const beats = () => h.prompts.filter(row => row.text.includes('LEASE-HEARTBEAT')).map(row => row.id);
  assert.deepEqual(beats(), ['b1']);
  const confirmed = h.body.bridge.rosterPush.relays.confirmedAt;
  h.body.bridge.destroy();
  t.mock.timers.tick(60000);
  assert.equal(h.body.ctx.identity.originalStatus(h.body.ctx.manager.get('b1'), h.body.ctx.manager), true);
  assert.equal((await h.active()).device, h.body.device, 'offline but within the home lease does not switch to another device');
  t.mock.timers.tick(60000);
  assert.equal(Date.now() - confirmed, 120000);
  home.tick(); member.tick();
  assert.equal((await h.active()).device, h.body.device);
  t.mock.timers.tick(60000);
  home.tick(); member.tick();
  await untilDone(() => h.prompts.some(row => row.id === 'h1' && row.text.includes('LEASE-HEARTBEAT')), 'home origin wakes only after its longer lease expires');
  assert.deepEqual(beats(), ['b1', 'h1'], 'from start to finish no phase wakes both devices; the shorter member lease leaves a no-wake gap');
  assert.equal((await h.active()).device, null);
  await h.reply('h1');
  assert.ok(h.body.ctx.manager.runtime('b1').proc, 'positive control: the disconnected old member is still awake before reconciliation');
  await h.body.start();
  await untilDone(() => !h.body.ctx.manager.runtime('b1').proc, 'returning member learns it is no longer active and stops without relying on a command');
  assert.deepEqual(beats(), ['b1', 'h1']);
});

test('a real home backend rebuild preserves the active member and starts its lease at the new home start, not lastSeen zero', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 4, 9).getTime() });
  t.after(() => t.mock.timers.reset());
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'PERSISTED-ACTIVE-MEMBER');
  await h.reply('b1');
  const expected = await h.active(), config = { ...h.home.ctx.config }, agents = h.home.ctx.agents;
  await h.body.push();
  const revision = h.body.bridge.rosterPush.relayFor(h.mouse).revision;
  assert.match(revision, /^[a-f0-9]{32}$/);
  h.body.bridge.destroy();
  await h.home.close();
  t.mock.timers.tick(300000);
  const resumed = await boot(t, agents, config, { agents, workspaces: config.workspaces });
  const read = async () => {
    const response = await resumed.call('GET', h.endpoint);
    assert.equal(response.status, 200);
    return response.body.active;
  };
  assert.deepEqual(await read(), expected, 'home restart retains the member even though its in-memory lastSeen is zero');
  assert.equal(resumed.ctx.identity.relay.projection(h.mouse, resumed.ctx.manager).revision, revision,
    'a real home rebuild retains the same authoritative active-record revision');
  t.mock.timers.tick(179999);
  assert.deepEqual(await read(), expected);
  t.mock.timers.tick(1);
  assert.equal((await read()).device, null);
});
