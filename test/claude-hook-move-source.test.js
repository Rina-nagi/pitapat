'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const perms = require('./permission-fixture');
const validateManifest = require('../kit/core/hooks/validateManifest');
const { fixture, SETTINGS, LOCAL, MANIFEST, SECRET, command, group, source, originals, preview, move, assertOpaque } = require('./fixtures/claude-hook-move.cjs');

test('一源坏JSON另一源好只搬好的，源000原生错误分invalid，删源分missing，不500不漏env', async t => {
  for (const state of ['invalid-json', 'unreadable', 'missing']) await t.test(state, async sub => {
    const h = await fixture(sub);
    h.json(SETTINGS, source({ Stop: [group('', command('stay-unreadable'))] }));
    h.json(LOCAL, source({ Stop: [group('', command('good'))] }));
    if (state === 'invalid-json') h.write(SETTINGS, `{\n "env": "${SECRET}",\n bad\n}\n`);
    if (state === 'missing') fs.unlinkSync(h.file(SETTINGS));
    const check = async () => {
      const before = state === 'unreadable' ? null : originals(h)[SETTINGS];
      const planned = await preview(h);
      assert.equal(planned.sources[0].status, state === 'missing' ? 'missing' : 'invalid');
      if (state === 'invalid-json') assert.equal(planned.sources[0].line, 3);
      assert.deepEqual(planned.movable.map(entry => entry.command), ['good']); assertOpaque(planned);
      const result = await move(h, planned.fingerprint);
      assert.equal(result.status, 200); assertOpaque(result.body);
      assert.equal(result.body.sources[0].status, planned.sources[0].status);
      assert.equal(validateManifest(JSON.parse(fs.readFileSync(h.file(MANIFEST), 'utf8'))).supported[0].hook.command, 'good');
      if (state !== 'unreadable') assert.deepEqual(originals(h)[SETTINGS], before);
      assert.deepEqual(result.body.backups.map(item => item.of), [LOCAL]);
    };
    if (state === 'unreadable') {
      const before = fs.readFileSync(h.file(SETTINGS));
      await perms.restrictingAsync(h.file(SETTINGS), 0o000, 0o644, async () => {
        assert.throws(() => fs.readFileSync(h.file(SETTINGS)), error => ['EACCES', 'EPERM'].includes(error.code));
        await check();
      });
      assert.deepEqual(fs.readFileSync(h.file(SETTINGS)), before);
    } else await check();
  });
});
