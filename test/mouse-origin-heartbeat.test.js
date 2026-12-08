'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: realDelay } = require('node:timers/promises');
const HomeHeartbeat = require('../src/lib/HomeHeartbeat');
const MouseBodies = require('../src/lib/mouse-bodies');
const { rig } = require('./fixtures/mouse-origin-routing-rig.cjs');

async function until(check, label) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await realDelay(10);
  }
  assert.fail(label);
}

function heartbeat(t, h, member, logs) {
  const result = new HomeHeartbeat({ manager: member.ctx.manager, delivery: member.bridge.delivery,
    directory: member.dir, intervalMs: 60000,
    config: { enabled: true, schedule: { [h.mouse]: [10, 11] }, template: 'ORIGIN-HEARTBEAT' },
    say: (level, text) => logs.push(text) });
  t.after(() => result.destroy());
  result.start();
  return result;
}

test('bridge heartbeat refreshes unchanged roster ownership before the next slot when home changes the original', async t => {
  t.after(() => t.mock.timers.reset());
  let bodies;
  const save = MouseBodies.prototype.save;
  t.mock.method(MouseBodies.prototype, 'save', function (records) { bodies = this; return save.call(this, records); });
  const h = await rig(t);
  const logs = [];
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: new Date(2026, 11, 4, 9, 59).getTime() });
  const first = heartbeat(t, h, h.original, logs), second = heartbeat(t, h, h.body, logs);
  await Promise.all([first.refreshing, second.refreshing]);
  t.mock.timers.tick(60000);
  await Promise.all([first.refreshing, second.refreshing]);
  await until(() => h.prompts.some(row => row.id === 'o1' && row.text.includes('ORIGIN-HEARTBEAT')), 'the original reads the scheduled heartbeat');
  assert.equal(h.prompts.some(row => row.id === 'b1'), false);
  assert.ok(logs.includes(`心跳跳过身体：${h.mouse}`));
  await h.reply('o1');
  const originalKey = bodies.bindings().find(row => row.binding?.device === h.original.device).id;
  const record = { mouse: h.mouse, origin: { workspaceId: h.mouse, device: h.body.device },
    devices: [{ device: h.original.device, keyId: originalKey }] };
  assert.equal(MouseBodies.validRecord(record), true);
  const fingerprints = [h.original, h.body].map(member => member.bridge.rosterPush.lastFingerprint);
  bodies.save(new Map([[h.mouse, record]]));
  assert.equal(h.body.ctx.manager.deps.identity.pickWindow(h.body.ctx.manager.list(), h.body.ctx.manager), null,
    'before refresh the stale body projection would stop this new original');
  const authoritative = await h.home.call('GET', '/api/mouse-bodies');
  assert.equal(authoritative.body.mice[0].origin.device, h.body.device);
  t.mock.timers.tick(60 * 60000);
  await Promise.all([first.refreshing, second.refreshing]);
  await until(() => h.prompts.some(row => row.id === 'b1' && row.text.includes('ORIGIN-HEARTBEAT')), 'the new original wakes without changing its member roster');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('ORIGIN-HEARTBEAT')).map(row => row.id), ['o1', 'b1']);
  assert.deepEqual([h.original, h.body].map(member => member.bridge.rosterPush.lastFingerprint), fingerprints,
    'ownership refresh does not depend on a changed member roster');
  await h.reply('b1');
});
