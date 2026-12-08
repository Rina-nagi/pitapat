'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rig, companionRoster, until } = require('./fixtures/companion-home-address-rig.cjs');

for (const companion of [true, false]) {
  test(`home-address mentions: a side address stays window-level with companion ${companion}`, async t => {
    const roster = companionRoster({ side: true });
    roster.workspaces[0].companion = companion;
    if (!companion) roster.agents = roster.agents.filter(row => row.id !== 'a2');
    const h = await rig(t, { roster });
    for (const row of roster.agents) assert.equal((await h.warm(row.id)).status, 200);
    const before = (await h.listed())[0].activeMain;
    const marker = `side-address-${companion}`;
    const result = await h.home.call('POST', '/api/group/chat', { message: `@companion-a-s33333333 ${marker}` });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.mentions, ['companion-a-s33333333']);
    const history = await h.home.call('GET', '/api/group/history');
    assert.equal(history.status, 200);
    assert.deepEqual(JSON.parse(history.body.messages.find(row => row.content.includes(marker)).metadata).mentions,
      [{ id: 'companion-a-s33333333', mouseTarget: false }]);
    await until(() => h.prompts.some(row => row.text.includes(marker)), 'side address reaches a runtime');
    assert.deepEqual(h.prompts.filter(row => row.text.includes(marker)).map(row => row.id), ['aside']);
    assert.equal((await h.listed())[0].activeMain, before);
    await h.reply('aside');
  });
}

test('home-address mentions: mouse address and a name shared by both mains remain mouse-level', async t => {
  const roster = companionRoster();
  roster.workspaces[0].homeIdentity.name = 'Shared main';
  for (const row of roster.agents) row.displayName = 'Shared main';
  const h = await rig(t, { roster });
  for (const id of ['a1', 'a2']) assert.equal((await h.warm(id)).status, 200);
  for (const [name, marker] of [['companion-a', 'mouse-address-call'], ['Shared main', 'shared-name-call']]) {
    const result = await h.home.call('POST', '/api/group/chat', { message: `@${name} ${marker}` });
    assert.equal(result.status, 200);
    const history = await h.home.call('GET', '/api/group/history');
    assert.equal(history.status, 200);
    const mentions = JSON.parse(history.body.messages.find(row => row.content.includes(marker)).metadata).mentions;
    assert.ok(mentions.length > 0);
    assert.ok(mentions.every(row => row.mouseTarget === true));
    await until(() => h.prompts.some(row => row.text.includes(marker)), 'mouse call reaches a runtime');
    assert.deepEqual(h.prompts.filter(row => row.text.includes(marker)).map(row => row.id), ['a2']);
    assert.equal((await h.listed())[0].activeMain, 'a2');
    await h.reply('a2');
  }
});
