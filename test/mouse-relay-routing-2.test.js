'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, direct, group, homeOnlyWake, untilDone } = require('./fixtures/mouse-relay-rig.cjs');

test('explicit window-id work and group calls still reach that inactive window without taking the active member claim', async t => {
  const h = await relayRig(t);
  await h.enable(true);
  await direct(h, h.body, 'b1', 'BODY-ACTIVE-FOR-EXACT-CALL');
  await h.reply('b1');
  const before = await h.active();
  homeOnlyWake(h)('h1', 'EXACT-HOME-WINDOW-WORK', '新工作', 'system', { orderId: 'EXACT-HOME' });
  await h.poll();
  await untilDone(() => h.prompts.some(row => row.id === 'h1' && row.text.includes('EXACT-HOME-WINDOW-WORK')), 'explicit inactive home window reads named work');
  await h.reply('h1');
  await group(h, 'h2', 'EXACT-SECOND-HOME-WINDOW-GROUP');
  await untilDone(() => h.prompts.some(row => row.id === 'h2' && row.text.includes('EXACT-SECOND-HOME-WINDOW-GROUP')), 'explicit second window reads group stdin');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('EXACT-SECOND-HOME-WINDOW-GROUP')).map(row => row.id), ['h2']);
  assert.deepEqual(await h.active(), before);
  await h.reply('h2');
});

test('a member-origin mouse id and its workspace name both follow the active body instead of being mistaken for the old main id', async t => {
  const h = await relayRig(t, { homeOrigin: false });
  await h.enable(true);
  await direct(h, h.original, 'o2', 'ORIGINAL-MEMBER-ROUND');
  await h.reply('o2');
  await direct(h, h.body, 'b1', 'BODY-TAKES-MEMBER-ORIGIN');
  await h.reply('b1');
  const wake = homeOnlyWake(h);
  for (const name of [h.mouse, '梅']) {
    const marker = `MEMBER-ORIGIN-NAME-${name}`;
    wake(name, marker, '新工作', 'system', { orderId: 'MEMBER-ORIGIN-RELAY' });
    await h.poll();
    await untilDone(() => h.prompts.some(row => row.id === 'b1' && row.text.includes(marker)), 'the body reads the original workspace named work');
    assert.deepEqual(h.prompts.filter(row => row.text.includes(marker)).map(row => row.id), ['b1']);
    await h.reply('b1');
  }
});
