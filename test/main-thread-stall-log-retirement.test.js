'use strict';

const { test } = require('node:test');
const { checkLogFailure } = require('./main-thread-stall-fixture.cjs');

test('real Node keeps serving and preserves samples when diagnostic retirement hits ENOSPC', {
  timeout: 60000,
}, t => checkLogFailure(t, 'node', true));
