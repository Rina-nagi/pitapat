'use strict';

const { test, assert, rig, until, texts, seedTarget } = require('./fixtures/companion-several-rig.cjs');

test('several 07: Telegram fallback and remembered sources stay in their own companion', async t => {
  const h = await rig(t);
  h.receive('b1', 'B-only-incoming', 1);
  await until(() => h.prompts.some(row => row.id === 'b1' && row.text === 'B-only-incoming'), 'B receives');
  await h.reply('b1', 'B-source-control');
  await until(() => h.sent.some(row => row.text === 'B-source-control'), 'B remembered source sends');
  assert.equal(h.sent.find(row => row.text === 'B-source-control').id, 'b1');
  await h.complete('a2', 'A-without-incoming');
  await until(() => h.sent.some(row => row.text === 'a2-answer'), 'A fallback sends');
  assert.equal(h.sent.find(row => row.text === 'a2-answer').id, 'a1', 'A with no incoming Telegram must use A1, never a B bot');
  h.receive('a2', 'A-remembers-A2', 2);
  await until(() => h.prompts.some(row => row.id === 'a2' && row.text === 'A-remembers-A2'), 'A2 receives');
  await h.reply('a2', 'A2-source-control');
  await until(() => h.sent.some(row => row.text === 'A2-source-control'), 'A2 remembered source sends');
  assert.equal(h.sent.find(row => row.text === 'A2-source-control').id, 'a2');
  h.receive('b1', 'B-later-incoming', 3);
  await until(() => h.prompts.some(row => row.id === 'b1' && row.text === 'B-later-incoming'), 'B receives again');
  await h.reply('b1', 'B-later-answer');
  await h.complete('a2', 'A-after-B');
  await until(() => h.sent.filter(row => row.text === 'a2-answer').length === 2, 'A second answer sends');
  assert.equal(h.sent.filter(row => row.text === 'a2-answer').at(-1).id, 'a2');
});

test('several 08: B relay disabled keeps its existing session while A relay still works', async t => {
  const h = await rig(t, { relayB: { enabled: false } });
  const old = seedTarget(h, 'b2', 'B-kept-context');
  h.record('a1', 'user', 'A-positive-relay');
  h.record('b1', 'user', 'B-not-to-be-carried');
  await h.complete('a2', 'A-switch-with-relay');
  assert.deepEqual(texts(h.context('a2')), ['A-positive-relay']);
  await h.complete('b2', 'B-switch-without-relay');
  assert.equal(h.manager.runtime('b2').localSessionId, old.localSessionId);
  assert.deepEqual(texts(h.context('b2')), ['B-kept-context']);
});

test('several 09: A carries only A handoff and originals even when B handoff is newer', async t => {
  const h = await rig(t);
  h.handoff('a1', 'handoff.md', 'A-ONLY-SUMMARY', '2026-01-01T00:00:00Z');
  h.handoff('b1', 'handoff.md', 'B-NEWER-SUMMARY', '2026-01-02T00:00:00Z');
  h.record('b1', 'user', 'B-ONLY-ORIGINAL', '2026-01-04T00:00:00Z');
  await h.complete('b2', 'B-source-control');
  assert.deepEqual(texts(h.context('b2')), ['B-NEWER-SUMMARY', 'B-ONLY-ORIGINAL']);
  h.record('a1', 'user', 'A-ONLY-ORIGINAL', '2026-01-03T00:00:00Z');
  await h.complete('a2', 'A-isolated-carry');
  assert.deepEqual(texts(h.context('a2')), ['A-ONLY-SUMMARY', 'A-ONLY-ORIGINAL']);
});
