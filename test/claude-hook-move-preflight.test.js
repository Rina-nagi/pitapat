'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { EventEmitter, once } = require('node:events');
const { HOOK_JSON_LIMIT } = require('../src/lib/runners/claude-workspace-hooks');
const { fixture, SETTINGS, command, group, source, originals, backups, sameFile, preview, move } = require('./fixtures/claude-hook-move.cjs');

test('同工作区真实并发第二趟409，先一趟完成后占用释放', async t => {
  const h = await fixture(t);
  h.json(SETTINGS, source({ Stop: [group('', command('move'))] }));
  const planned = await preview(h);
  const events = new EventEmitter();
  const entered = once(events, 'entered', { signal: AbortSignal.timeout(15000) });
  let release;
  const paused = new Promise(resolve => { release = resolve; });
  const open = fs.promises.open.bind(fs.promises);
  let caught = false;
  t.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (!caught && sameFile(file, h.file(SETTINGS))) {
      caught = true; events.emit('entered'); await paused;
    }
    return open(file, ...args);
  });
  const first = move(h, planned.fingerprint);
  let completed;
  try {
    await entered;
    const second = await move(h, planned.fingerprint);
    assert.equal(second.status, 409); assert.equal(second.body.code, 'move_in_progress');
  } finally { release(); completed = await first; }
  assert.equal(completed.status, 200);
  assert.equal((await move(h, (await preview(h)).fingerprint)).body.code, 'nothing_to_move');
});

test('全staying或两源都没有的nothing_to_move不建备份', async t => {
  for (const present of [false, true]) await t.test(String(present), async sub => {
    const h = await fixture(sub);
    if (present) h.json(SETTINGS, source({ UserPromptSubmit: [group('', command('echo transcript_path'))] }));
    const before = originals(h);
    const result = await move(h, (await preview(h)).fingerprint);
    assert.equal(result.status, 409); assert.equal(result.body.code, 'nothing_to_move');
    assert.deepEqual(originals(h), before); assert.deepEqual(backups(h), []);
  });
});

test('搬后超过真实接头限额409带字数/限额，原件不动且不建备份', async t => {
  const h = await fixture(t);
  h.json(SETTINGS, source({ Stop: [group('', command('x'.repeat(HOOK_JSON_LIMIT)))] }));
  const before = originals(h);
  const planned = await preview(h);
  assert.ok(planned.after.manifestChars > HOOK_JSON_LIMIT);
  const result = await move(h, planned.fingerprint);
  assert.equal(result.status, 409); assert.equal(result.body.code, 'manifest_too_long');
  assert.deepEqual(result.body.details, { manifestChars: planned.after.manifestChars, limits: planned.after.limits });
  assert.deepEqual(Object.keys(result.body).sort(), ['code', 'details', 'error']);
  assert.deepEqual(originals(h), before); assert.deepEqual(backups(h), []);
});
