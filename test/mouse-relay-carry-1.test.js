'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { rig, direct, group } = require('./fixtures/mouse-origin-routing-rig.cjs');
const { untilDone } = require('./routes-helpers.cjs');
const { carried } = require('./fixtures/mouse-relay-rig.cjs');

test('two backends relay home → member → home, carrying both sides and routing a mouse mention only to the active device', async t => {
  const h = await rig(t, { companion: true, homeOrigin: true, relay: true });
  assert.equal((await h.home.call('PATCH', `/api/mouse-bodies/${h.mouse}/relay`, { enabled: true })).status, 200);
  await h.body.push();
  for (const message of ['HOME-ONE', 'HOME-TWO', 'HOME-THREE']) {
    await direct(h, h.home, 'h1', message);
    await h.reply('h1');
  }
  await direct(h, h.body, 'b1', 'MEMBER-FIRST');
  await untilDone(() => !h.home.ctx.manager.runtime('h1').proc, 'old home main stopped');
  assert.match(await carried(h.body, 'b1'), /HOME-ONE/);
  assert.match(await carried(h.body, 'b1'), /HOME-TWO/);
  assert.match(await carried(h.body, 'b1'), /HOME-THREE/);
  await h.reply('b1');
  await h.body.push();
  await group(h, '梅', 'ONLY-ACTIVE-MEMBER');
  await untilDone(() => h.prompts.some(row => row.id === 'b1' && row.text.includes('ONLY-ACTIVE-MEMBER')), 'member reads group stdin');
  assert.equal(h.prompts.some(row => row.id.startsWith('h') && row.text.includes('ONLY-ACTIVE-MEMBER')), false);
  await h.reply('b1');
  await direct(h, h.home, 'h1', 'HOME-RETURN');
  await h.poll();
  await untilDone(() => !h.body.ctx.manager.runtime('b1').proc, 'old member main stopped');
  assert.match(await carried(h.home, 'h1'), /MEMBER-FIRST/);
  assert.match(await carried(h.home, 'h1'), /HOME-THREE/);
  await h.reply('h1');
});

test('switch defaults off in an old registration, persists only at home, and clearing it leaves both windows running', async t => {
  const h = await rig(t, { companion: true, homeOrigin: true });
  const endpoint = `/api/mouse-bodies/${h.mouse}/relay`;
  const before = await h.home.call('GET', endpoint);
  assert.equal(before.status, 200);
  assert.equal(before.body.enabled, false);
  await direct(h, h.home, 'h1', 'DEFAULT-HOME');
  await h.reply('h1');
  await direct(h, h.body, 'b1', 'DEFAULT-BODY');
  await h.reply('b1');
  assert.ok(h.home.ctx.manager.runtime('h1').proc);
  assert.equal((await h.home.call('PATCH', endpoint, { enabled: true })).status, 200);
  assert.equal((await h.home.call('GET', endpoint)).body.enabled, true);
  const record = JSON.parse(fs.readFileSync(require('node:path').join(h.home.dir, 'mouse-bodies.json'), 'utf8'));
  assert.equal(record.mice.find(row => row.mouse === h.mouse).crossDeviceRelay, true);
  assert.equal((await h.home.call('PATCH', endpoint, { enabled: false })).status, 200);
  assert.ok(h.home.ctx.manager.runtime('h1').proc);
  assert.ok(h.body.ctx.manager.runtime('b1').proc);
  assert.equal((await h.home.call('GET', endpoint)).body.active, null);
});
