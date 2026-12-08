'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const perms = require('./permission-fixture');
const { fixture, SETTINGS, MANIFEST, command, group, source, encoded, preview, move } = require('./fixtures/claude-hook-move.cjs');

test('脚本真拒读只留下这一条，预览200且其它命令照常搬', async t => {
  const h = await fixture(t);
  const script = h.write('locked.sh', '#!/bin/sh\nprintf done\n');
  const locked = group('', command('./locked.sh'));
  const input = source({ Stop: [locked, group('', command('echo movable'))] });
  h.json(SETTINGS, input);
  await perms.restrictingAsync(script, 0o000, 0o644, async () => {
    assert.throws(() => fs.readFileSync(script, 'utf8'), error => ['EACCES', 'EPERM'].includes(error.code));
    const planned = await preview(h);
    assert.deepEqual(planned.staying.map(item => [item.command, item.why]), [['./locked.sh', 'script_unreadable']]);
    assert.deepEqual(planned.movable.map(item => item.command), ['echo movable']);
    const result = await move(h, planned.fingerprint);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.moved.map(item => item.command), ['echo movable']);
    assert.deepEqual(fs.readFileSync(h.file(SETTINGS)), encoded({ ...input, hooks: { Stop: [locked] } }));
    assert.deepEqual(JSON.parse(fs.readFileSync(h.file(MANIFEST), 'utf8')).hooks.Stop, [group('', command('echo movable'))]);
  });
});

test('项目变量四种写法只用于定位转录脚本，未知变量留下且原命令不改', async t => {
  const h = await fixture(t);
  h.write('.claude/hooks/x.sh', '#!/bin/sh\n# transcript_path\nprintf done\n');
  const known = ['$CLAUDE_PROJECT_DIR/.claude/hooks/x.sh', '"$CLAUDE_PROJECT_DIR"/.claude/hooks/x.sh',
    '${CLAUDE_PROJECT_DIR}/.claude/hooks/x.sh', '"${CLAUDE_PROJECT_DIR}"/.claude/hooks/x.sh'];
  const unknown = ['$OTHER/.claude/hooks/x.sh', '${CLAUDE_PROJECT_DIR_OTHER}/.claude/hooks/x.sh'];
  const kept = [...known, ...unknown].map(value => group('', command(value)));
  const input = source({ UserPromptSubmit: [...kept, group('', command('echo movable'))] });
  h.json(SETTINGS, input);
  const planned = await preview(h);
  assert.deepEqual(planned.staying.map(item => [item.command, item.why]), [
    ...known.map(value => [value, 'reads_transcript']), ...unknown.map(value => [value, 'script_unreadable']),
  ]);
  assert.deepEqual(planned.movable.map(item => item.command), ['echo movable']);
  const result = await move(h, planned.fingerprint);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.staying, planned.staying);
  assert.deepEqual(fs.readFileSync(h.file(SETTINGS)), encoded({ ...input, hooks: { UserPromptSubmit: kept } }));
  assert.deepEqual(JSON.parse(fs.readFileSync(h.file(MANIFEST), 'utf8')).hooks.UserPromptSubmit, [group('', command('echo movable'))]);
});
