'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { rig, companionRoster, until } = require('./fixtures/companion-home-address-rig.cjs');

test('home-address window: stamped window-level call wakes precisely the addressed second main', async t => {
  const h = await rig(t, { roster: companionRoster() });
  for (const id of ['a2', 'a1']) assert.equal((await h.warm(id)).status, 200);
  assert.equal((await h.listed())[0].activeMain, 'a1');
  const before = fs.readFileSync(h.recordFile, 'utf8');
  const result = await h.home.call('POST', '/api/group/chat', { message: '@companion-a-m22222222 exact-window-call' });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.mentions, ['companion-a-m22222222']);
  await until(() => h.prompts.some(row => row.text.includes('exact-window-call')), 'window call reaches a runtime');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('exact-window-call')).map(row => row.id), ['a2']);
  assert.equal((await h.listed())[0].activeMain, 'a1');
  assert.equal(fs.readFileSync(h.recordFile, 'utf8'), before);
  await h.reply('a2');
});

test('home-address window: background target uses the second address even while the first main is awake', async t => {
  const h = await rig(t, { roster: companionRoster() });
  for (const id of ['a2', 'a1']) assert.equal((await h.warm(id)).status, 200);
  assert.equal((await h.listed())[0].activeMain, 'a1');
  const before = fs.readFileSync(h.recordFile, 'utf8');
  await h.home.ctx.dispatcher.deliverDirect('companion-a-m22222222', 'exact-background-target', { showReply: false });
  const pending = await h.home.call('GET', '/api/dm/pending', undefined, { token: h.issued.body.key });
  assert.equal(pending.status, 200);
  assert.ok(pending.body.pending.some(row => row.type === 'background' && row.target === 'companion-a-m22222222'));
  await h.poll();
  await until(() => h.prompts.some(row => row.text.includes('exact-background-target')), 'background reaches a runtime');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('exact-background-target')).map(row => row.id), ['a2']);
  assert.equal((await h.listed())[0].activeMain, 'a1');
  assert.equal(fs.readFileSync(h.recordFile, 'utf8'), before);
  await h.reply('a2');
});

test('home-address window: unreadable active record defaults to the first roster main and keeps the call', async t => {
  const h = await rig(t, { roster: companionRoster(), brokenActive: true });
  assert.equal(fs.readFileSync(h.recordFile, 'utf8'), '{broken');
  assert.equal((await h.listed())[0].activeMain, 'a1');
  const result = await h.home.call('POST', '/api/group/chat', { message: '@Mouse A broken-record-call' });
  assert.equal(result.status, 200);
  await until(() => h.prompts.some(row => row.text.includes('broken-record-call')), 'fallback call reaches a runtime');
  const recipients = h.prompts.filter(row => row.text.includes('broken-record-call')).map(row => row.id);
  assert.deepEqual(recipients, ['a1']);
  assert.equal((await h.listed())[0].activeMain, 'a1');
  await h.reply('a1');
  assert.equal((await h.warm('a2')).status, 200);
  assert.ok(h.prompts.some(row => row.id === 'a2'), 'the other window is observable when genuinely called');
});
