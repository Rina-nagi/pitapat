'use strict';

require('./clean-caller-env');
const test = require('node:test');
const { SETTINGS, LOCAL, refusedLink } = require('./fixtures/claude-hook-move.cjs');

test('源目录/两源/清单目录软链或Windows junction拒搬，不动外面、不建备份', async t => {
  for (const [relative, kind] of [['.claude', 'dir'], [SETTINGS, 'file'], [LOCAL, 'file'], ['.agents', 'dir']]) {
    await t.test(relative, sub => refusedLink(sub, relative, kind));
  }
});
