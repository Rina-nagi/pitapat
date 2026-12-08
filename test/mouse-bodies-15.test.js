'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const path = require('node:path');
const DeviceKeyStore = require('../src/lib/device-keys');
const { MOUSE, BODY, ORIGIN, home } = require('./mouse-bodies-fixture.cjs');

test('mouse bodies: C-014 deleting a member body retains other grants and original utterances and memories', async t => {
  const h = await home(t, 'member');
  assert.equal((await h.add()).status, 200);
  const spare = { ...BODY, id: 'spare-b', mouse: 'spare-mouse', name: 'B留窗', mouseName: 'B留鼠', mouseAliases: [] };
  assert.deepEqual((await h.push('device-b', [BODY, spare], h.b.key)).body.accepted, [BODY.id, spare.id]);
  assert.equal((await h.call('POST', '/api/threads', { name: 'other-before', owner: spare.mouse }, { token: h.b.key })).status, 200);
  assert.equal((await h.call('GET', `/api/agent/${spare.id}/history`, undefined, { token: h.b.key })).status, 200);
  h.ctx.conversationArchive.backfill({ created: true });
  const quote = '成员身体删除以后，这句原话和记忆仍归原居A。';
  assert.equal((await h.call('POST', `/api/agent/${BODY.id}/chat`, { message: quote })).status, 200);
  const remembered = await h.call('POST', `/api/agent/${BODY.id}/memory/add`, { items: [
    { content: '成员身体退场也保留的旧事。', quote, title: '成员身体旧事', triggers: ['成员身体'] },
  ] }, { token: h.b.key });
  assert.equal(remembered.status, 200);
  const keys = new DeviceKeyStore({ file: path.join(h.dir, 'device-keys.json') });
  const before = keys.bindings().find(row => row.id === h.b.id).binding.entries;
  assert.ok(before.some(entry => entry.mouse === MOUSE));
  assert.ok(h.ctx.conversationArchive.sourceFor(h.ctx.manager.get(ORIGIN.id)).some(row => row.content === quote));
  assert.equal((await h.remove()).status, 200);
  assert.deepEqual(keys.bindings().find(row => row.id === h.b.id).binding.entries, before.filter(entry => entry.mouse !== MOUSE));
  assert.ok(h.ctx.manager.get(spare.id));
  assert.equal((await h.call('POST', '/api/threads', { name: 'other-after', owner: spare.mouse }, { token: h.b.key })).status, 200);
  assert.equal((await h.call('GET', `/api/agent/${spare.id}/history`, undefined, { token: h.b.key })).status, 200);
  assert.ok(h.ctx.conversationArchive.sourceFor(h.ctx.manager.get(ORIGIN.id)).some(row => row.content === quote));
  const memories = await h.call('POST', `/api/agent/${ORIGIN.id}/memory/list`, {}, { token: h.a.key });
  assert.equal(memories.status, 200);
  assert.ok(memories.body.entries.some(entry => entry.id === remembered.body.results[0].id));
});
