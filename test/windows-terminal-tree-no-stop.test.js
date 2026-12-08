'use strict';

const test = require('node:test');
const windowsTerminalHarness = require('./windows-terminal-harness.cjs');

test('Windows console closure diagnostic without explicit process stops', { skip: process.platform !== 'win32', timeout: 85000 }, async t => {
  await windowsTerminalHarness(t, 'tree-no-stop');
});
