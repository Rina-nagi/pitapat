'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, direct, pullStop, untilDone } = require('./fixtures/mouse-relay-rig.cjs');

test('an already received stop is obeyed when the final home refresh is unavailable', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'MEMBER-BEFORE-HOME-LOSS');
  await direct(h, h.home, 'h1', 'NEW-ACTIVE-HOME');
  await pullStop(h);
  const refresh = t.mock.method(h.body.bridge.rosterPush, 'refresh', () => null);
  await h.reply('b1');
  await untilDone(() => !h.body.ctx.manager.runtime('b1').proc, 'unavailable authority does not cancel an explicit stop');
  assert.ok(refresh.mock.calls.length > 0);
  refresh.mock.restore();
  await h.reply('h1');
  await untilDone(() => h.commands().some(row => row.status === 'done'), 'member reports the explicit stop');
  assert.equal(h.commands().at(-1).result.stopped, true);
  assert.match(h.commands().at(-1).result.reason, /家暂时问不到/);
});

test('a lost stop command is repaired by the next successful roster reconciliation', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'MEMBER-BEFORE-LOST-COMMAND');
  await h.reply('b1');
  const issue = t.mock.method(h.home.ctx.deviceCommands, 'issue', () => { throw new Error('fixture_command_not_delivered'); });
  await direct(h, h.home, 'h1', 'HOME-AFTER-LOST-COMMAND');
  assert.ok(h.body.ctx.manager.runtime('b1').proc, 'positive control: no command has stopped the old member');
  assert.equal(issue.mock.calls.length, 1);
  issue.mock.restore();
  await h.body.push();
  await untilDone(() => !h.body.ctx.manager.runtime('b1').proc, 'roster reconciliation stops the stale member without a command');
  assert.deepEqual(h.commands(), []);
  assert.ok(h.home.ctx.manager.runtime('h1').proc);
  await h.reply('h1');
});
