'use strict';

const test = require('node:test');
const { unreadableCut } = require('./fixtures/relay-handoff-network.cjs');

test('an unreadable local cut is not supplemented and still carries the good home handoff or the legacy local one (legacy empty receipt)', async t => {
  for (const hasHome of [true, false]) await t.test(`legacy empty receipt, ${hasHome ? 'home available' : 'home empty'}`, t => unreadableCut(t, 'legacy empty receipt', hasHome));
});
