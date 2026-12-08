const test = require('node:test');
const assert = require('node:assert/strict');
const { rosterListView } = require('../src/lib/roster-list-view');

const row = (id, collected) => ({ id, name: id, kind: 'side', thread: '线', collected, mouse: 'm', window: id });

test('the roster tool leaves collected side windows out and keeps the rest as they are', () => {
  const reply = { ok: true, data: { roster: [row('a', false), row('b', true), row('c', false)] } };
  assert.deepEqual(rosterListView(reply).data.roster, [row('a', false), row('c', false)]);
});

test('a failed reply or one without a roster list passes through untouched', () => {
  const failed = { ok: false, data: { error: 'down' } };
  assert.equal(rosterListView(failed), failed);
  const odd = { ok: true, data: { roster: null } };
  assert.equal(rosterListView(odd), odd);
});
