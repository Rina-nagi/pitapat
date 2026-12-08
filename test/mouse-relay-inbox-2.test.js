'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayRig, untilDone } = require('./fixtures/mouse-relay-rig.cjs');

for (const kind of ['private', 'group']) {
  test(`closed relay ${kind} mail reaches original stdin without waiting for roster refresh`, async t => {
    const h = await relayRig(t, { homeOrigin: false });
    await h.enable(false);
    await h.original.push();
    const bridge = h.original.bridge;
    assert.equal(bridge.rosterPush.relayFor(h.mouse), null);
    const gate = Promise.withResolvers();
    t.after(() => gate.resolve(null));
    t.mock.method(bridge.rosterPush, 'refresh', () => gate.promise);
    const marker = `CLOSED-REFRESH-${kind}`;
    const sent = kind === 'private'
      ? await h.home.call('POST', `/api/agent/${h.mouse}/chat`, { message: marker })
      : await h.home.call('POST', '/api/group/chat', { message: `@梅 ${marker}` });
    assert.equal(sent.status, 200);
    await h.poll();
    await untilDone(() => h.prompts.some(row => row.id === 'o1' && row.text.includes(marker)),
      `closed ${kind} mail reaches original stdin before roster refresh settles`);
    if (kind === 'private') assert.equal(bridge.inbox.dmSeen.has(sent.body.dmId), true);
    assert.equal(h.prompts.filter(row => row.text.includes(marker)).length, 1);
    await h.reply('o1');
  });
}
