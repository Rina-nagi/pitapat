'use strict';

const { test } = require('node:test');
const { checkRecovery } = require('./main-thread-stall-fixture.cjs');

test('killed node backend replays a captured stack once across two restarts', { timeout: 80000 },
  t => checkRecovery(t, 'node', 'stream'));
