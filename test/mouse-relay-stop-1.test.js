'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, direct, pullStop, untilDone } = require('./fixtures/mouse-relay-rig.cjs');

test('the old member answers its running user turn before stopping and the new home turn never waits for it', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'OLD-MEMBER-RUNNING');
  const old = h.processes.get('b1'), job = h.body.ctx.manager.runtime('b1').currentJob;
  await direct(h, h.home, 'h1', 'NEW-HOME-STARTS-NOW');
  await pullStop(h);
  assert.equal(h.body.ctx.manager.runtime('b1').currentJob, job);
  assert.equal(old.exitCode, null, 'old user turn was not killed');
  assert.ok(h.home.ctx.manager.runtime('h1').currentJob, 'new device is already running her next line');
  await h.reply('b1');
  await untilDone(() => !h.body.ctx.manager.runtime('b1').proc, 'member stops after completing the old turn');
  await untilDone(() => old.exitCode !== null, 'the retired member process actually closes');
  await h.reply('h1');
  await untilDone(() => h.commands().some(row => row.status === 'done'), 'stop result is read back from the home ledger');
  assert.equal(h.commands().at(-1).result.stopped, true);
});

test('a member that becomes active again while its stop is waiting is not stopped after either pending user turn', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'MEMBER-FIRST-TURN');
  await direct(h, h.home, 'h1', 'HOME-TAKES-OVER');
  await pullStop(h);
  const old = h.processes.get('b1');
  assert.equal((await h.body.call('POST', '/api/agent/b1/chat', { message: 'MEMBER-TAKES-BACK' })).status, 200);
  assert.equal((await h.active()).device, h.body.device);
  assert.equal(old.exitCode, null, 'the pending stop has not killed the running first user turn');
  await h.reply('b1');
  await h.poll();
  await untilDone(() => h.prompts.some(row => row.id === 'b1' && row.text.includes('MEMBER-TAKES-BACK')), 'reclaimed member receives her second line');
  const reclaimed = h.processes.get('b1');
  if (h.body.ctx.manager.runtime('b1').currentJob) await h.reply('b1');
  await untilDone(() => h.commands().some(row => row.status === 'done'), 'the old stop command receives a definite result');
  const result = h.commands().find(row => row.status === 'done').result;
  assert.equal(result.stopped, false, 'the last authority read must cancel stopping the reclaimed device');
  assert.match(result.reason, /又是当前接力设备/);
  assert.equal(reclaimed.exitCode, null);
  assert.equal(h.body.ctx.manager.runtime('b1').proc, reclaimed);
  await h.reply('h1');
});
