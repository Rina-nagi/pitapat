'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rig, companionRoster, until } = require('./fixtures/companion-home-address-rig.cjs');

for (const [name, awake, sender, side] of [
  ['an awake sending main receives no echo', 'a2', 'a2', false],
  ['another awake main receives the sending main call', 'a1', 'a2', false],
  ['a side window call still reaches the awake main', 'a2', 'aside', true],
]) {
  test(`home-address echo: ${name}`, async t => {
    const roster = companionRoster({ side });
    const h = await rig(t, { roster });
    for (const id of [...roster.agents.filter(row => row.id !== awake).map(row => row.id), awake]) {
      assert.equal((await h.warm(id)).status, 200);
    }
    const marker = `echo-${sender}-${awake}`;
    const address = roster.agents.find(row => row.id === sender).homeIdentity.id;
    const result = await h.home.call('POST', '/api/group/post', { sender: address, content: `@Mouse A ${marker}` });
    assert.equal(result.status, 200);
    assert.equal(result.body.sender, address);
    const history = await h.home.call('GET', '/api/group/history');
    assert.equal(history.status, 200);
    const meta = JSON.parse(history.body.messages.find(row => row.content.includes(marker)).metadata);
    assert.equal(meta.sender, address);
    assert.deepEqual(meta.mentions, [{ id: 'companion-a', mouseTarget: true }]);
    if (sender === awake) {
      const control = `following-human-${awake}`;
      assert.equal((await h.home.call('POST', '/api/group/chat', { message: `@Mouse A ${control}` })).status, 200);
      await until(() => h.prompts.some(row => row.text.includes(marker) || row.text.includes(control)),
        'the sending-main call or the following control reaches a runtime');
      assert.deepEqual(h.prompts.filter(row => row.text.includes(marker)), []);
      assert.deepEqual(h.prompts.filter(row => row.text.includes(control)).map(row => row.id), [awake]);
    } else {
      await until(() => h.prompts.some(row => row.text.includes(marker)), 'a different sender reaches the awake main');
      assert.deepEqual(h.prompts.filter(row => row.text.includes(marker)).map(row => row.id), [awake]);
    }
    assert.equal((await h.listed()).find(row => row.id === 'A').activeMain, awake);
    await h.reply(awake);
  });
}
