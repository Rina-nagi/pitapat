'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { relayRig, direct, carried, untilDone } = require('./fixtures/mouse-relay-rig.cjs');
const { write } = require('./fixtures/relay-handoff-write.cjs');

for (const origin of ['home', 'member']) test(`a real ${origin} foreground write publishes only its opening and the other backend carries it after the consumed cut`, async t => {
  const h = await relayRig(t);
  await h.enable(true);
  const from = origin === 'home' ? h.home : h.body, source = origin === 'home' ? 'h1' : 'b1';
  const to = origin === 'home' ? h.body : h.home, target = origin === 'home' ? 'b1' : 'h1';
  await direct(h, from, source, 'COVERED-BEFORE-HANDOFF');
  await h.reply(source);
  const sourceAtHome = origin === 'home' ? source : from.ctx.manager.get(source).homeIdentity.id;
  const row = h.home.ctx.store.msg.all.all(`dm-${sourceAtHome}`).find(row => row.content === 'COVERED-BEFORE-HANDOFF');
  const text = `${origin.toUpperCase()}-NEW-SUMMARY`;
  const file = await write(h, from, source, text, ({ product }) => {
    if (product.role !== 'opening') return;
    h.home.ctx.store.msg.insert.run(`dm-${sourceAtHome}`, 'user', 'ARRIVED-DURING-WRITE-NOT-YET-CONSUMED',
      new Date().toISOString(), JSON.stringify({ dm: true, dmId: require('node:crypto').randomUUID() }));
  });
  await untilDone(() => h.home.ctx.identity.relay.latestHandoff(h.mouse)?.text === text, 'the completed opening is stored at home');
  const saved = h.home.ctx.identity.relay.latestHandoff(h.mouse);
  assert.equal(saved.sinceId, row.id);
  assert.equal(saved.windowId, sourceAtHome);
  assert.equal(saved.device, origin === 'home' ? null : h.body.device);
  assert.equal(JSON.parse(fs.readFileSync(`${file}.relay.json`, 'utf8')).boundary.sinceId, row.id);
  await direct(h, from, source, 'AFTER-THE-HANDOFF');
  await h.reply(source);
  await direct(h, to, target, 'CURRENT-OTHER-BACKEND');
  const context = await carried(to, target);
  assert.match(context, new RegExp(text));
  assert.match(context, /AFTER-THE-HANDOFF/);
  assert.match(context, /ARRIVED-DURING-WRITE-NOT-YET-CONSUMED/);
  assert.doesNotMatch(context, /COVERED-BEFORE-HANDOFF|NOT-THE-OPENING|CURRENT-OTHER-BACKEND/);
  assert.equal(h.prompts.filter(row => row.id === target && row.text.includes('CURRENT-OTHER-BACKEND')).length, 1);
  await h.reply(target);
});

for (const offset of [-300000, 300000]) test(`a local new handoff uses home row order despite a ${offset / 60000} minute writing clock difference`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-05T12:00:00Z') });
  t.after(() => t.mock.timers.reset());
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'OLD-BODY-COVERED');
  await h.reply('b1');
  const at = Date.now();
  t.mock.timers.setTime(at + offset);
  const file = await write(h, h.body, 'b1', 'BODY-CLOCK-SUMMARY');
  fs.utimesSync(file, new Date(at + offset), new Date(at + offset));
  await untilDone(() => h.home.ctx.identity.relay.latestHandoff(h.mouse)?.text === 'BODY-CLOCK-SUMMARY', 'the summary was published');
  t.mock.timers.setTime(at);
  await direct(h, h.home, 'h1', 'HOME-AFTER-CUT');
  await h.reply('h1');
  await direct(h, h.body, 'b1', 'BODY-RECLAIM');
  const context = await carried(h.body, 'b1');
  assert.match(context, /BODY-CLOCK-SUMMARY/);
  assert.match(context, /HOME-AFTER-CUT/);
  assert.doesNotMatch(context, /OLD-BODY-COVERED|BODY-RECLAIM/);
  await h.reply('b1');
});
