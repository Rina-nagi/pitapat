'use strict';

const { test, assert, rig, until, texts } = require('./fixtures/companion-several-rig.cjs');

test('legacy companion sleeping and waking keeps the original single-workspace behavior', async t => {
  const h = await rig(t, { legacy: true });
  const rows = await h.listed();
  assert.equal(rows.companion.companion, true);
  assert.equal(rows.desk.companion, false);
  await h.complete('a', 'legacy-A-awake');
  assert.ok(h.manager.runtime('a').proc);
  await h.complete('b', 'legacy-switch-B');
  assert.equal(h.manager.runtime('a').proc, null);
  assert.ok(h.manager.runtime('b').proc);
  assert.equal((await h.listed()).companion.activeMain, 'b');
  assert.deepEqual(h.prompts.filter(row => row.text === 'legacy-switch-B').map(row => row.id), ['b']);
});

test('legacy companion Telegram still enters the active main and replies from the receiving bot', async t => {
  const h = await rig(t, { legacy: true });
  await h.complete('b', 'legacy-TG-select-B');
  h.receive('a', 'legacy-phone-input');
  await until(() => h.prompts.some(row => row.text === 'legacy-phone-input'), 'legacy phone produces a prompt');
  assert.deepEqual(h.prompts.filter(row => row.text === 'legacy-phone-input').map(row => row.id), ['b']);
  await h.reply('b', 'legacy-phone-answer');
  await until(() => h.sent.some(row => row.text === 'legacy-phone-answer'), 'legacy bot sends');
  assert.equal(h.sent.find(row => row.text === 'legacy-phone-answer').id, 'a');
  assert.equal(h.manager.runtime('a').proc, null);
});

test('legacy companion relay still carries the same handoff and later originals', async t => {
  const h = await rig(t, { legacy: true });
  h.handoff('a', 'handoff.md', 'LEGACY-SUMMARY', '2026-01-01T00:00:00Z');
  h.record('a', 'user', 'legacy-question', '2026-01-02T00:00:00Z');
  h.record('a', 'assistant', 'legacy-answer', '2026-01-03T00:00:00Z');
  await h.complete('b', 'legacy-current-line');
  assert.deepEqual(texts(h.context('b')), ['LEGACY-SUMMARY', 'legacy-question', 'legacy-answer']);
  assert.deepEqual(h.prompts.filter(row => row.text === 'legacy-current-line').map(row => row.id), ['b']);
});
