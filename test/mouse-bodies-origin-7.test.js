'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { originHome, MOUSE } = require('./mouse-bodies-fixture.cjs');

const ASK = '以前来源和本机备份的原话是什么';

test('origin: real recall consumers discard both warmed original caches after scope replacement', async t => {
  const h = await originHome(t, { claim: false });
  t.mock.method(h.library.vectorIndex, 'beginRecall', () => ({
    embed: async () => [[1, 0]], vectors: () => [],
    rerank: async (_query, docs) => docs.map((_, index) => ({ index, score: 0.99 })),
  }));
  const runtime = h.ctx.manager.runtime('local-origin'), sent = [];
  t.mock.method(runtime, 'readCommands', async () => ({ known: true, commands: [] }));
  t.mock.method(runtime, 'send', message => { sent.push(message); return Promise.resolve({ text: '' }); });
  const localChat = () => h.call('POST', '/api/agent/local-origin/chat', { message: ASK });
  const sourceRecall = async (session, auth) => {
    const posted = await h.call('POST', `/api/agent/${h.sourceEntry.id}/chat`, { message: ASK });
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
    const row = h.ctx.store.msg.all.all(`dm-${h.sourceEntry.id}`)
      .filter(item => item.role === 'user' && item.content === ASK).at(-1);
    const dmId = JSON.parse(row.metadata).dmId;
    assert.ok(dmId, '真实桥接递话写入了可定位的dmId');
    return h.call('POST', `/api/agent/${h.sourceEntry.id}/memory/recall`, {
      message: ASK, dmId, localSessionId: session, sessionStartedAt: new Date().toISOString(),
    }, auth);
  };
  const sourceBefore = await sourceRecall('cache-source-before', { token: h.a.key });
  assert.equal(sourceBefore.status, 200, JSON.stringify(sourceBefore.body));
  assert.match(sourceBefore.body.prefix, /来源独有的原话/, '正对照：来源范围的真实原话兜底已暖');
  assert.equal((await localChat()).status, 200);
  assert.match(sent[0], /本机备份独有的旧原话/, '正对照：本机范围的真实原话兜底已暖');
  assert.equal((await h.claimIdentity(MOUSE)).status, 200);
  const changed = await h.swap();
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal((await localChat()).status, 200);
  assert.match(sent.at(-1), /来源独有的原话/);
  assert.doesNotMatch(sent.at(-1), /本机备份独有的旧原话/);
  assert.equal((await h.call('DELETE', `/api/mouse-bodies/${MOUSE}/device-a`)).status, 200);
  assert.deepEqual((await h.push('device-a', [h.sourceEntry])).body.accepted, [h.sourceEntry.id]);
  const sourceAfter = await sourceRecall('cache-source-after', {});
  assert.equal(sourceAfter.status, 200, JSON.stringify(sourceAfter.body));
  assert.equal(sourceAfter.body.prefix, '', '来源范围已空，不能把旧缓存中的原话再注入');
});
