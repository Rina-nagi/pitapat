'use strict';

const { assert, test } = require('./routes-helpers.cjs');
const { BODY, ORIGIN, home } = require('./mouse-bodies-fixture.cjs');

for (const origin of ['local', 'member']) {
  test(`mouse bodies: ${origin} original partition reads body utterances, memories and recall rounds`, async t => {
    const h = await home(t, origin);
    assert.equal((await h.add()).status, 200);
    assert.deepEqual((await h.push('device-b', [BODY], h.b.key)).body.accepted, [BODY.id]);
    h.ctx.conversationArchive.backfill({ created: true });
    const quote = '我给鲸鱼模型挂了一只橙色风铃。';
    assert.equal((await h.call('POST', `/api/agent/${BODY.id}/chat`, { message: quote })).status, 200);
    const written = await h.call('POST', `/api/agent/${BODY.id}/memory/add`, { items: [
      { content: '她给鲸鱼模型挂了橙色风铃。', title: '橙色风铃', quote, triggers: ['鲸鱼风铃'] },
    ] }, { token: h.b.key });
    assert.equal(written.status, 200, JSON.stringify(written.body));
    assert.equal(written.body.results[0].inserted, true);
    const ask = '鲸鱼风铃下次还会响吗？';
    const sent = await h.call('POST', `/api/agent/${BODY.id}/chat`, { message: ask });
    assert.equal(sent.status, 200);
    const recalled = await h.call('POST', `/api/agent/${BODY.id}/memory/recall`, {
      message: ask, dmId: sent.body.dmId, localSessionId: null, sessionStartedAt: null,
    }, { token: h.b.key });
    assert.equal(recalled.status, 200);
    assert.match(recalled.body.prefix, /橙色风铃/);
    const original = h.ctx.manager.get(origin === 'local' ? 'local-m' : ORIGIN.id);
    const entries = h.ctx.conversationArchive.sourceFor(original);
    assert.ok(entries.some(row => row.content === quote), '从原窗的权威原话读口读回');
    const memories = origin === 'local' ? await h.call('GET', '/api/workspaces/space-m/memory')
      : await h.call('POST', `/api/agent/${ORIGIN.id}/memory/list`, {}, { token: h.a.key });
    assert.equal(memories.status, 200);
    assert.equal(memories.body.entries[0].id, written.body.results[0].id);
    const rounds = origin === 'local' ? await h.call('GET', '/api/workspaces/space-m/memory/recall-log')
      : await h.call('POST', `/api/agent/${ORIGIN.id}/memory/recall-log`, { limit: 20 }, { token: h.a.key });
    assert.equal(rounds.status, 200);
    assert.equal(rounds.body.rounds[0].messageExcerpt, ask);
    assert.equal(rounds.body.rounds[0].windowId, BODY.id);
    assert.equal(rounds.body.rounds[0].surfaced[0].entryId, written.body.results[0].id);
  });
}

test('mouse bodies: deletion notifies before unregistering, rejects repush and keeps original data', async t => {
  const h = await home(t, 'local');
  assert.equal((await h.add()).status, 200);
  assert.deepEqual((await h.push('device-b', [BODY], h.b.key)).body.accepted, [BODY.id]);
  h.ctx.conversationArchive.backfill({ created: true });
  const quote = '删掉身体B以后，这句原话还留在家里。';
  assert.equal((await h.call('POST', `/api/agent/${BODY.id}/chat`, { message: quote })).status, 200);
  const remembered = await h.call('POST', `/api/agent/${BODY.id}/memory/add`, { items: [
    { content: '身体退场也保留的旧事。', quote, title: '身体的旧事', triggers: ['身体B'] },
  ] }, { token: h.b.key });
  assert.equal(remembered.status, 200);
  const before = await h.call('GET', '/api/workspaces/space-m/memory');
  assert.equal(before.body.entries[0].id, remembered.body.results[0].id);
  await h.ctx.dispatcher.deliverDirect(BODY.id, '还在排队的一句后台话');
  assert.ok((await h.call('GET', '/api/dm/pending')).body.pending.some(event => event.target === BODY.id && event.type === 'background'));
  const unregister = h.ctx.manager.unregisterBridged.bind(h.ctx.manager);
  let observed = false;
  const observeRemoval = t.mock.method(h.ctx.manager, 'unregisterBridged', id => {
    if (id === BODY.id) {
      assert.ok(h.ctx.manager.get(id), '顺序观察时窗还在');
      assert.ok(h.ctx.logbook.query({ q: '待拍板回复没递到 梅' }).entries.length > 0, '先通过原有通知口叫过一声');
      observed = true;
    }
    return unregister(id);
  });
  assert.equal((await h.remove()).status, 200);
  assert.equal(observed, true, '真的走了撤窗入口');
  observeRemoval.mock.restore();
  assert.ok(!(await h.call('GET', '/api/roster?group=app')).body.roster.some(row => row.id === BODY.id));
  const repush = await h.push('device-b', [BODY], h.b.key);
  assert.deepEqual(repush.body.accepted, []);
  assert.equal(repush.body.rejected[0].reason, 'taken');
  assert.ok(h.ctx.conversationArchive.sourceFor(h.ctx.manager.get('local-m')).some(row => row.content === quote));
  assert.equal((await h.call('GET', '/api/workspaces/space-m/memory')).body.entries[0].id, remembered.body.results[0].id);
});
