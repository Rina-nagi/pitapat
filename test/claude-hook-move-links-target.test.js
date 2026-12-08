'use strict';

require('./clean-caller-env');
const test = require('node:test');
const { MANIFEST, refusedLink } = require('./fixtures/claude-hook-move.cjs');

test('清单/账目录/备份目录软链或Windows junction拒搬，不动外面、不建备份', async t => {
  for (const [relative, kind] of [[MANIFEST, 'file'], ['.mousecrew', 'dir'], ['.mousecrew/hooks-backup', 'dir']]) {
    await t.test(relative, sub => refusedLink(sub, relative, kind));
  }
});
