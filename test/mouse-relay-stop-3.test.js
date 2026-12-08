'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, direct, untilDone } = require('./fixtures/mouse-relay-rig.cjs');

test('an old member returns unsupported once and the home warns once without resending the stop', async t => {
  const h = await relayRig(t, { bodyCommandHandlers: {} });
  await h.enable(true);
  await direct(h, h.body, 'b1', 'OLD-MEMBER-WITHOUT-STOP-HANDLER');
  await h.reply('b1');
  const service = h.home.ctx.manager.companionActive().relayStop;
  const say = t.mock.method(service, 'say');
  const issue = t.mock.method(h.home.ctx.deviceCommands, 'issue');
  await direct(h, h.home, 'h1', 'HOME-AFTER-OLD-MEMBER');
  await h.body.bridge.commands.poll(h.body.bridge.controller);
  await untilDone(() => h.commands().some(row => row.status === 'unsupported'), 'unsupported result is persisted in the home command ledger');
  service.tick(); service.tick();
  assert.equal(say.mock.calls.filter(row => row.arguments[1].includes('不支持跨设备停窗命令')).length, 1);
  assert.equal(issue.mock.calls.length, 1);
  assert.equal(h.commands().length, 1);
  await h.reply('h1');
});

test('an expired stop blocked behind a running copy is repaired by roster reconciliation before the copy finishes', async t => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const h = await relayRig(t, { bodyCommandHandlers: { 'mouse-copy-probe': () => gate.promise } });
  await h.enable(true);
  await direct(h, h.body, 'b1', 'MEMBER-BEFORE-BLOCKED-STOP');
  await h.reply('b1');
  const commands = h.body.bridge.commands;
  const copy = h.home.ctx.deviceCommands.issue({ device: h.body.device, name: 'mouse-copy-probe', params: {},
    timeoutMs: 600000, ttlMs: 600000 });
  await commands.poll(h.body.bridge.controller);
  await untilDone(() => commands.active?.id === copy, 'the existing serial command lane is occupied by a copy');
  await direct(h, h.home, 'h1', 'HOME-AFTER-BLOCKED-STOP');
  assert.equal(h.commands().at(-1).status, 'waiting');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  t.mock.timers.tick(120001);
  await commands.poll(h.body.bridge.controller);
  assert.equal(h.commands().at(-1).status, 'expired');
  assert.ok(h.body.ctx.manager.runtime('b1').proc, 'positive control: the blocked command did not stop the member');
  await h.body.push();
  await untilDone(() => !h.body.ctx.manager.runtime('b1').proc, 'reconciliation stops the member even while the copy still owns the command lane');
  assert.equal(commands.active.id, copy);
  assert.equal(h.commands().length, 1);
  assert.equal(h.commands()[0].status, 'expired');
  assert.ok(h.home.ctx.manager.runtime('h1').proc);
  gate.resolve();
  await untilDone(() => h.home.ctx.deviceCommands.read(copy).status === 'done', 'the original copy command still completes normally');
  t.mock.timers.reset();
  await h.reply('h1');
});
