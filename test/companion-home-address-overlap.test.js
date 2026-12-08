'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { rig, companionRoster, until } = require('./fixtures/companion-home-address-rig.cjs');

for (const [name, mouse, recipients] of [
  ['a longer mouse name and another mouse window keep independent ownership', '橡树屋', ['b1', 'a2']],
  ['a mouse name and its second window both receive their own mention', '橡树', ['a1', 'a2']],
]) {
  test(`home-address overlap: ${name}`, async t => {
    const roster = companionRoster({ twoMice: true });
    roster.workspaces[0].homeIdentity.name = '橡树';
    roster.workspaces[1].homeIdentity.name = '橡树屋';
    const h = await rig(t, { roster });
    for (const id of ['a2', 'b2', 'a1', 'b1']) assert.equal((await h.warm(id)).status, 200);
    const address = 'companion-a-m22222222';
    const marker = `mixed-mention-${mouse}`;
    const result = await h.home.call('POST', '/api/group/chat', { message: `@${mouse} @${address} ${marker}` });
    assert.equal(result.status, 200);
    const expected = recipients.map(id => roster.agents.find(row => row.id === id).homeIdentity.id).sort();
    assert.deepEqual(result.body.mentions.sort(), expected);
    const history = await h.home.call('GET', '/api/group/history');
    assert.equal(history.status, 200);
    const meta = JSON.parse(history.body.messages.find(row => row.content.includes(marker)).metadata).mentions;
    assert.deepEqual(meta.find(row => row.id === address), { id: address, mouseTarget: false });
    assert.deepEqual(meta.filter(row => row.id !== address), [{ id: expected.find(id => id !== address), mouseTarget: true }]);
    await until(() => recipients.every(id => h.prompts.some(row => row.id === id && row.text.includes(marker))),
      'both independently addressed runtimes receive the group message');
    assert.deepEqual(h.prompts.filter(row => row.text.includes(marker)).map(row => row.id).sort(), [...recipients].sort());
    const listed = await h.listed();
    assert.equal(listed.find(row => row.id === 'A').activeMain, 'a1');
    assert.equal(listed.find(row => row.id === 'B').activeMain, 'b1');
    for (const id of recipients) await h.reply(id);
  });
}
