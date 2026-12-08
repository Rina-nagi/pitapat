'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { fixture, until, table, legacyWindow, captureWindow, manifest, collection, retained, refused } = require('./window-process-fixture.cjs');

for (const phase of ['first', 'poll', 'between']) {
  const nativeWindows = phase === 'between';
  const during = nativeWindows ? 'between native Windows operations' : `during ${phase} process-table read`;
  test(`takeover excludes synchronous blocking ${during}`, {
    skip: nativeWindows ? process.platform !== 'win32' : process.platform === 'win32', timeout: 80000,
  }, async t => {
    const f = fixture(t);
    const legacy = await legacyWindow(f, !nativeWindows, {});
    const file = manifest(f, legacy);
    Object.assign(f.recoveryFault, { phase, ms: nativeWindows ? 11000 : 4000 });
    const backend = await f.launch();
    t.after(() => t.diagnostic(backend.output()));
    const result = await backend.call('send', 'worker', 'after blocked recovery');
    assert.ok(result.text.length >= 200000);
    const current = await table();
    assert.equal(current.some(row => row.pid === legacy.root.pid && row.birthMs === legacy.root.birthMs && !row.zombie), false,
      'the real predecessor is gone');
    assert.equal(fs.existsSync(file), false, 'the predecessor manifest was removed');
    assert.doesNotMatch(backend.output(), /Legacy.*认不出，没收/, 'the initial takeover must not time out before a retry succeeds');
    const initial = await until(() => collection(backend), `initial ${phase} collection outcome; ${backend.output()}`);
    assert.deepEqual(initial.outcomes.map(row => row.resolved), [true], 'the first collection really resolved the old identity');
    const detail = initial.outcomes[0].detail;
    assert.ok(detail === '收掉' || (nativeWindows && detail === '进程身份已变化，没收变号的进程'));
    assert.ok(backend.output().split(/\r?\n/).includes(`[window-processes] 窗口 Legacy (worker) pid=${legacy.root.pid} 会话=legacy-s：${detail}`));
    assert.match(backend.output(), new RegExp(`\\[recovery-block\\].*"phase":"${phase}".*"event":"end"`));
    if (nativeWindows) {
      assert.ok(legacy.branch.every(saved => !current.some(row => row.pid === saved.pid && row.birthTicks === saved.birthTicks)),
        'every identity in the original Windows tree is gone');
      const lines = backend.output().split('\n');
      const blockStart = lines.findIndex(line => line.startsWith('[recovery-block] ') && line.includes('"event":"start"'));
      const before = lines.slice(0, blockStart).filter(line => line.startsWith('[window-process-trace] '));
      const completed = JSON.parse(before.at(-1).slice('[window-process-trace] '.length));
      assert.equal(completed.method, 'beginTermination');
      assert.equal(completed.event, 'step-end', 'the real ender finished before the block, with no reader started in between');
      const blockEndIndex = lines.findIndex(line => line.startsWith('[recovery-block] ') && line.includes('"event":"end"'));
      const blockEnd = JSON.parse(lines[blockEndIndex].slice('[recovery-block] '.length));
      assert.ok(blockEnd.ended - blockEnd.started >= 10000, 'the Windows block exceeded the original wait budget');
      const next = JSON.parse(lines.slice(blockEndIndex + 1).find(line => line.startsWith('[window-process-trace] ')).slice('[window-process-trace] '.length));
      assert.equal(next.method, 'read');
      assert.equal(next.event, 'step-start');
      assert.ok(next.at >= blockEnd.ended, 'the next native read began after the long block');
    }
    await captureWindow(f, backend, 'worker');
  });
}

test('a late first process-table result survives synchronous blocking', {
  skip: process.platform === 'win32', timeout: 80000,
}, async t => {
  const f = fixture(t);
  const legacy = await legacyWindow(f, true, {});
  const file = manifest(f, legacy);
  fs.writeFileSync(f.faultFile, JSON.stringify('late'));
  Object.assign(f.recoveryFault, { phase: 'first', ms: 4000 });
  const backend = await f.launch();
  t.after(() => t.diagnostic(backend.output()));
  const initial = await until(() => collection(backend), `initial late-reader outcome; ${backend.output()}`);
  const lines = backend.output().split('\n');
  const finishLine = lines.find(line => line.startsWith('[late-reader-finish] '));
  const blockLine = lines.find(line => line.startsWith('[recovery-block] ') && line.includes('"event":"end"'));
  assert.ok(finishLine && blockLine, 'both real backend ordering events were observed');
  const finished = JSON.parse(finishLine.slice('[late-reader-finish] '.length));
  const block = JSON.parse(blockLine.slice('[recovery-block] '.length));
  assert.ok(finished.at > block.endedAt, 'the process-table result ended after synchronous blocking');
  assert.deepEqual(initial.outcomes.map(row => row.resolved), [true], 'the initial late-reader collection resolved the predecessor');
  const result = await backend.call('send', 'worker', 'after the late first process table');
  assert.ok(result.text.length >= 200000);
  const current = await table();
  assert.equal(current.some(row => row.pid === legacy.root.pid && row.birthMs === legacy.root.birthMs && !row.zombie), false);
  assert.equal(fs.existsSync(file), false);
  assert.match(backend.output(), /Legacy.*收掉/);
  assert.doesNotMatch(backend.output(), /Legacy.*认不出，没收/);
  await captureWindow(f, backend, 'worker');
});

for (const blocked of [false, true]) {
  test(`a hung process reader exhausts its wait budget after blocking=${blocked}`, {
    skip: blocked && process.platform === 'win32', timeout: 80000,
  }, async t => {
    const f = fixture(t);
    const legacy = await legacyWindow(f, process.platform !== 'win32', {});
    const file = manifest(f, legacy);
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(f.faultFile, JSON.stringify('hang'));
    if (blocked) Object.assign(f.recoveryFault, { phase: 'first', ms: 4000 });
    const backend = await f.launch();
    t.after(() => t.diagnostic(backend.output()));
    const limitMs = process.platform === 'win32' ? 10000 : 3000;
    const blockedMs = blocked ? 4000 : 0;
    await refused(backend, 'reader never answers', blockedMs + limitMs + 2000);
    const initial = await until(() => collection(backend), 'initial hung-reader outcome');
    assert.deepEqual(initial.outcomes.map(row => row.resolved), [false]);
    assert.ok(initial.elapsedMs >= blockedMs + limitMs - 200,
      `waiting budget was consumed by the block: ${initial.elapsedMs}ms`);
    assert.ok(initial.elapsedMs <= blockedMs + limitMs + 2000,
      `hung reader did not terminate within its waiting budget: ${initial.elapsedMs}ms`);
    await retained(backend, legacy, file, original);
    assert.match(backend.output(), /Legacy.*认不出，没收/);
    assert.doesNotMatch(backend.output(), /\[window-signal\]/, 'no window signal was sent without a readable identity');
    const readers = await backend.call('readerPids');
    assert.ok(readers.length, 'positive control observed a real hung reader process');
    if (process.platform !== 'win32') {
      await until(async () => !(await table()).some(row => readers.includes(row.pid) && !row.zombie), 'aborted ps helper is gone');
    }
    fs.unlinkSync(f.faultFile);
    const result = await backend.call('send', 'worker', 'repair the process reader');
    assert.ok(result.text.length >= 200000);
    await captureWindow(f, backend, 'worker');
    assert.equal(fs.existsSync(file), false, 'repair resolves the retained authoritative record');
  });
}
