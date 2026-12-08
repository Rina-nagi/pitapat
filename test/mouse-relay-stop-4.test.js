'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const HomeHeartbeat = require('../src/lib/HomeHeartbeat');
const { relayRig, direct, pullStop, untilDone } = require('./fixtures/mouse-relay-rig.cjs');

test('a relay stop waits only for this mouse main turn and leaves its side and another workspace running', async t => {
  const h = await relayRig(t, { bodyExtras: true });
  await h.enable(true);
  const manager = h.body.ctx.manager, other = ['b-side', 'z-other'];
  const work = other.map(id => manager.sendBackgroundMessage(id, `KEEP-RUNNING-${id}`, { showReply: true }));
  await untilDone(() => other.every(id => h.prompts.some(row => row.id === id && row.text.includes(`KEEP-RUNNING-${id}`))),
    'positive control: the side and unrelated workspace both read their own real stdin');
  const jobs = other.map(id => manager.runtime(id).currentJob), processes = other.map(id => manager.runtime(id).proc);
  await direct(h, h.body, 'b1', 'ONLY-THIS-MAIN-SHOULD-STOP');
  await direct(h, h.home, 'h1', 'HOME-AFTER-SCOPE-CHECK');
  await pullStop(h);
  assert.ok(manager.runtime('b1').currentJob);
  await h.reply('b1');
  await untilDone(() => !manager.runtime('b1').proc, 'the addressed mouse main stops while unrelated turns remain open');
  for (const [index, id] of other.entries()) {
    assert.equal(manager.runtime(id).currentJob, jobs[index]);
    assert.equal(manager.runtime(id).proc, processes[index]);
    assert.equal(processes[index].exitCode, null);
  }
  for (const id of other) await h.reply(id);
  await Promise.all(work);
  await h.reply('h1');
});

test('a heartbeat queued behind the old user turn is removed persistently and never resumes when that member is called again', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 4, 9, 59).getTime() });
  t.after(() => t.mock.timers.reset());
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'MEMBER-BEFORE-QUEUED-HEARTBEAT');
  await h.reply('b1');
  const bridge = h.body.bridge;
  bridge.heartbeat.destroy();
  const beat = new HomeHeartbeat({ manager: h.body.ctx.manager, delivery: bridge.delivery, directory: h.body.dir,
    config: { enabled: true, schedule: { [h.mouse]: [9, 10] }, template: 'MUST-CANCEL-OLD-HEARTBEAT' } });
  bridge.heartbeat = beat;
  beat.start();
  await beat.refreshing;
  await untilDone(() => h.prompts.some(row => row.id === 'b1' && row.text.includes('MUST-CANCEL-OLD-HEARTBEAT')),
    'positive control: the same configured heartbeat reaches the idle member stdin');
  await h.reply('b1');
  await direct(h, h.body, 'b1', 'OLD-USER-TURN-BLOCKS-HEARTBEAT');
  t.mock.timers.tick(60000);
  await beat.tick();
  assert.ok(beat.state.pending[h.mouse], 'the next hourly heartbeat is really queued behind her running turn');
  await direct(h, h.home, 'h1', 'HOME-WHILE-OLD-HEARTBEAT-QUEUED');
  await pullStop(h);
  await h.reply('b1');
  await untilDone(() => !h.body.ctx.manager.runtime('b1').proc, 'old user turn finishes before the main is stopped');
  assert.equal(JSON.parse(fs.readFileSync(beat.stateFile, 'utf8')).pending[h.mouse], undefined);
  await h.reply('h1');
  await direct(h, h.body, 'b1', 'MEMBER-RETURNS-IN-SAME-HOUR');
  await h.reply('b1');
  await beat.tick();
  assert.equal(h.prompts.filter(row => row.text.includes('MUST-CANCEL-OLD-HEARTBEAT')).length, 1,
    'the canceled pending heartbeat never reappears at the reactivated member');
});
