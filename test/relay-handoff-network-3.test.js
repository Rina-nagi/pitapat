'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { seed, saved, metadata, offlineWrite } = require('./fixtures/relay-handoff-network.cjs');
const { direct, carried, untilDone } = require('./fixtures/mouse-relay-rig.cjs');
const { write } = require('./fixtures/relay-handoff-write.cjs');

test('a home projection missing either handoff field writes no local cut and uses the legacy local carry', async t => {
  for (const missing of ['handoffEpoch', 'handoffScope']) await t.test(missing, async t => {
    const h = await seed(t), positive = await write(h, h.body, 'b1', 'UPGRADED-CONTROL');
    await untilDone(() => metadata(positive).sent, 'the upgraded sender confirms its real POST');
    assert.ok(fs.existsSync(`${positive}.relay.json`));
    assert.ok(h.wire.events.some(row => row.method === 'POST' && row.status === 200));
    const relay = h.home.ctx.identity.relay, projection = relay.projection.bind(relay);
    t.mock.method(relay, 'projection', (...args) => {
      const row = projection(...args);
      if (row) delete row[missing];
      return row;
    });
    await h.body.push();
    h.wire.events.length = 0;
    const file = await write(h, h.body, 'b1', 'LEGACY-LOCAL-SUMMARY');
    assert.equal(fs.existsSync(`${file}.relay.json`), false);
    await direct(h, h.body, 'b2', 'CURRENT-OLD-HOME');
    const context = await carried(h.body, 'b2');
    assert.match(context, /LEGACY-LOCAL-SUMMARY/);
    assert.doesNotMatch(context, /UPGRADED-CONTROL|OLD-HOME-SUMMARY|CURRENT-OLD-HOME/);
    assert.equal(h.wire.events.length, 0);
    await h.reply('b2');
  });
});

test('a pending valid local handoff replaces an unreadable home handoff and reaches the real model', async t => {
  const h = await seed(t), file = await offlineWrite(h);
  await direct(h, h.home, 'h1', 'HOME-AFTER-BAD-CUT');
  await h.reply('h1');
  const bad = '{unfinished home handoff';
  h.home.ctx.store.db.prepare('UPDATE mouse_relay_active SET handoff = ? WHERE mouse = ?').run(bad, h.mouse);
  h.wire.offline = false;
  h.wire.events.length = 0;
  await direct(h, h.body, 'b2', 'CURRENT-WITH-BAD-HOME');
  const context = await carried(h.body, 'b2');
  assert.deepEqual(h.wire.events.map(row => [row.method, row.status]), [['POST', 200], ['GET', 200]]);
  assert.match(context, /BODY-OFFLINE-SUMMARY/);
  assert.match(context, /HOME-AFTER-BAD-CUT/);
  assert.doesNotMatch(context, /OLD-HOME-SUMMARY|BODY-BEFORE-CUT|CURRENT-WITH-BAD-HOME/);
  assert.equal(metadata(file).sent, true);
  assert.equal(saved(h).text, 'BODY-OFFLINE-SUMMARY');
  await h.reply('b2');
});
