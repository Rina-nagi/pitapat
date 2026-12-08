'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: realDelay } = require('node:timers/promises');
const createLifetick = require('../src/lib/lifetick');
const { rig } = require('./fixtures/mouse-origin-routing-rig.cjs');

async function until(check, label) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await realDelay(10);
  }
  assert.fail(label);
}

test('lifetick keeps its one-shot timing and skips a known body', async t => {
  t.after(() => t.mock.timers.reset());
  const h = await rig(t);
  const logs = [];
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2026, 11, 4, 10).getTime() });
  const original = createLifetick({ manager: h.original.ctx.manager, clock: { setTimeout, clearTimeout } });
  const body = createLifetick({ manager: h.body.ctx.manager, clock: { setTimeout, clearTimeout },
    logger: { info: text => logs.push(text), warn: text => logs.push(text) } });
  t.after(() => { original.stop(); body.stop(); });
  original.humanMessage('o1'); body.humanMessage('b1');
  await Promise.all([h.original.bridge.rosterPush.refresh(), h.body.bridge.rosterPush.refresh()]);
  assert.ok(logs.some(text => text.includes('心跳跳过身体')));
  t.mock.timers.tick(50 * 60000);
  await until(() => h.prompts.some(row => row.id === 'o1'), 'the original lifetick reaches real stdin');
  assert.equal(h.prompts.some(row => row.id === 'b1'), false);
  t.mock.timers.reset();
  await h.reply('o1');
});
