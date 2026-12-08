'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { rig, companionRoster, until } = require('./fixtures/companion-home-address-rig.cjs');

async function sent(h, id) {
  const result = await h.member.call('POST', `/api/dm/${id}/post`, { content: `last-sent-${id}` });
  assert.equal(result.status, 200);
  await until(() => h.bridge.dmSent.windowFor(h.manager.list())?.id === id, 'successful reply records its window');
  const saved = JSON.parse(fs.readFileSync(path.join(h.member.dir, 'home-dm-sent.json'), 'utf8'));
  assert.equal(saved['companion-a'].windowId, id);
}

async function incoming(h, marker) {
  assert.equal((await h.home.call('POST', '/api/agent/companion-a/chat', { message: marker })).status, 200);
  await h.poll();
  await until(() => h.prompts.some(row => row.text.includes(marker)), 'private message reaches a runtime');
}

test('home-address dm: an older last-sending main cannot override the awake main', async t => {
  const h = await rig(t, { roster: companionRoster() });
  for (const id of ['a1', 'a2']) assert.equal((await h.warm(id)).status, 200);
  await sent(h, 'a1');
  const before = fs.readFileSync(h.recordFile, 'utf8');
  await incoming(h, 'private-awake-main');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('private-awake-main')).map(row => row.id), ['a2']);
  assert.equal(fs.readFileSync(h.recordFile, 'utf8'), before);
  await h.reply('a2');
});

test('home-address dm: the last-sending side remains the recipient without switching companion mains', async t => {
  const h = await rig(t, { roster: companionRoster({ side: true }) });
  for (const id of ['a1', 'a2']) assert.equal((await h.warm(id)).status, 200);
  await sent(h, 'aside');
  const before = fs.readFileSync(h.recordFile, 'utf8');
  await incoming(h, 'private-last-side');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('private-last-side')).map(row => row.id), ['aside']);
  assert.equal(fs.readFileSync(h.recordFile, 'utf8'), before);
  await h.reply('aside');
});

test('home-address dm: a pulled private event carrying ask still reaches its thread side', async t => {
  const marker = 'private-ask-thread-side';
  const h = await rig(t, { roster: companionRoster({ side: true }), active: { A: 'a2' }, pending: [
    { type: 'dm', dmId: 'ask-fixture-dm', target: 'companion-a', sender: 'human', content: marker,
      ts: new Date().toISOString(), ask: { id: 1, thread: 'topic' } },
  ] });
  await h.poll();
  await until(() => h.prompts.some(row => row.text.includes(marker)), 'ask-carrying event reaches a runtime');
  const recipients = h.prompts.filter(row => row.text.includes(marker)).map(row => row.id);
  assert.deepEqual(recipients, ['aside']);
  assert.equal(fs.readFileSync(h.recordFile, 'utf8'), h.initialRecord);
  await h.reply('aside');
  assert.equal((await h.warm('a1')).status, 200);
  assert.ok(h.prompts.some(row => row.id === 'a1'), 'a main is observable when genuinely called');
});
