'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const createLifetick = require('../src/lib/lifetick');
const HomeHeartbeat = require('../src/lib/HomeHeartbeat');
const { relayRig, direct, untilDone } = require('./fixtures/mouse-relay-rig.cjs');

test('opening without a claim keeps the general timer heartbeat at the origin without claiming a window', async t => {
  t.after(() => t.mock.timers.reset());
  const h = await relayRig(t);
  await h.enable(true);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const home = createLifetick({ manager: h.home.ctx.manager, clock: { setTimeout, clearTimeout } });
  const member = createLifetick({ manager: h.body.ctx.manager, clock: { setTimeout, clearTimeout } });
  t.after(() => { home.stop(); member.stop(); });
  home.humanMessage('h1'); member.humanMessage('b1');
  await h.body.bridge.rosterPush.refresh();
  const message = fs.readFileSync(path.join(__dirname, '../kit/seat/wake-message.md'), 'utf8').trim();
  t.mock.timers.tick(50 * 60000);
  await untilDone(() => h.prompts.some(row => row.id === 'h1' && row.text.includes(message)), 'origin reads the general heartbeat');
  assert.deepEqual(h.prompts.filter(row => row.text.includes(message)).map(row => row.id), ['h1']);
  assert.equal((await h.active()).windowId, null);
  t.mock.timers.reset();
  await h.reply('h1');
});

test('scheduled bridge heartbeats wake only the active member and do not transfer ownership', async t => {
  t.after(() => t.mock.timers.reset());
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'MEMBER-BEFORE-BRIDGE-HEARTBEAT');
  await h.reply('b1');
  const before = await h.active(), now = Date.now(), hour = new Date(now).getHours(), beats = [];
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
  for (const member of [h.home, h.body]) {
    const beat = new HomeHeartbeat({ manager: member.ctx.manager, delivery: member.bridge?.delivery, directory: member.dir,
      intervalMs: 60000, config: { enabled: true, schedule: { [h.mouse]: [hour] }, template: 'ACTIVE-MEMBER-BRIDGE-HEARTBEAT' } });
    beats.push(beat); t.after(() => beat.destroy()); beat.start();
  }
  await Promise.all(beats.map(beat => beat.refreshing));
  await untilDone(() => h.prompts.some(row => row.id === 'b1' && row.text.includes('ACTIVE-MEMBER-BRIDGE-HEARTBEAT')), 'active member reads the bridge heartbeat');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('ACTIVE-MEMBER-BRIDGE-HEARTBEAT')).map(row => row.id), ['b1']);
  assert.deepEqual(await h.active(), before);
  await h.reply('b1');
  t.mock.timers.tick(60000);
  await Promise.all(beats.map(beat => beat.refreshing));
  assert.deepEqual(h.prompts.filter(row => row.text.includes('ACTIVE-MEMBER-BRIDGE-HEARTBEAT')).map(row => row.id), ['b1']);
});
