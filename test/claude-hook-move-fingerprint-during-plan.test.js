'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { fixture, SETTINGS, LOCAL, MANIFEST, command, group, source,
  originals, backups, sameFile, preview, move } = require('./fixtures/claude-hook-move.cjs');

test('异步分类脚本时用户保存三文件之一，搬迁409保留新原件且不备份', async t => {
  for (const target of [SETTINGS, LOCAL, MANIFEST]) await t.test(target, async sub => {
    const h = await fixture(sub);
    const script = h.write('ordinary.sh', '#!/bin/sh\nprintf done\n');
    h.json(SETTINGS, source({ Stop: [group('', command('./ordinary.sh'))] }));
    h.json(LOCAL, source({}));
    h.json(MANIFEST, { hooks: {} });
    const planned = await preview(h);
    assert.equal(planned.movable.length, 1);
    const stat = fs.promises.stat.bind(fs.promises);
    let saved;
    sub.mock.method(fs.promises, 'stat', (file, ...args) => {
      if (!saved && typeof file === 'string' && sameFile(file, script)) {
        const settings = JSON.parse(fs.readFileSync(h.file(target), 'utf8'));
        if (target === MANIFEST) settings.hooks.Stop = [group('', command('editor-saved-command'))];
        else settings.model = 'editor-saved-model';
        h.json(target, settings);
        saved = originals(h);
        assert.deepEqual(JSON.parse(saved[target].bytes.toString('utf8')), settings);
      }
      return stat(file, ...args);
    });
    const result = await move(h, planned.fingerprint);
    assert.ok(saved, '真实分类脚本stat时已经保存并读回用户修改');
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'changed_since_preview');
    assert.deepEqual(originals(h), saved);
    assert.deepEqual(backups(h), []);
  });
});
