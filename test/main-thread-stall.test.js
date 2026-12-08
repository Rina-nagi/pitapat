'use strict';

const { test } = require('node:test');
const { checkStack } = require('./main-thread-stall-fixture.cjs');

test('real node backend records a stream callback stack and resumes', { timeout: 30000 }, t => checkStack(t, 'node', 'stream'));
test('real node backend records the wait to interrupt a native synchronous call', { timeout: 30000 }, t => checkStack(t, 'node', 'native'));
