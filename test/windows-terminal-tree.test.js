'use strict';

const test = require('node:test');
const windowsTerminalHarness = require('./windows-terminal-harness.cjs');

test('Windows terminal closes a foreground child and grandchild', { skip: process.platform !== 'win32', timeout: 85000 }, async t => {
  await windowsTerminalHarness(t, 'tree');
});
