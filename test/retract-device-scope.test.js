'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const deviceKeyAllowed = require('../src/lib/device-key-scope');

test('device keys cannot reach the three round endpoints through the outer scope', () => {
  for (const [method, path] of [
    ['GET', '/api/agent/local/rounds'],
    ['POST', '/api/agent/local/rounds/retract'],
    ['POST', '/api/agent/local/rounds/regenerate'],
  ]) assert.equal(deviceKeyAllowed(method, path), false, `${method} ${path}`);
});
