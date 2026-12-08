'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { fixture, until, table, legacyWindow, captureWindow, manifest, collection, retained, refused } = require('./window-process-fixture.cjs');

function utilityHost(backend, t) {
  t.diagnostic(JSON.stringify(backend.host));
  assert.equal(backend.host.type, 'utility');
  assert.match(backend.host.electron, /^\d+\./);
  assert.equal(backend.host.manager, 'AgentManager');
  assert.equal(backend.host.runtime, 'AgentRuntime');
  assert.notEqual(backend.host.pid, backend.child.pid, 'the backend is the real utility child, not Electron main');
}

test('utility takeover excludes blocking after real termination', {
  skip: process.platform === 'linux' && 'Linux backend runs under Node, not the desktop App', timeout: 80000,
}, async t => {
  const f = fixture(t);
  const windows = process.platform === 'win32';
  const legacy = await legacyWindow(f, !windows, {});
  const file = manifest(f, legacy);
  const phase = windows ? 'between' : 'poll';
  Object.assign(f.recoveryFault, { phase, ms: windows ? 11000 : 4000 });
  const backend = await f.launch('utility');
  t.after(() => t.diagnostic(backend.output()));
  utilityHost(backend, t);
  const result = await backend.call('send', 'worker', 'after utility recovery');
  assert.ok(result.text.length >= 200000);
  const current = await table();
  assert.equal(current.some(row => row.pid === legacy.root.pid && row.birthMs === legacy.root.birthMs && !row.zombie), false);
  assert.equal(fs.existsSync(file), false, 'the authoritative predecessor manifest was removed');
  assert.doesNotMatch(backend.output(), /Legacy.*认不出，没收/);
  const initial = await until(() => collection(backend), 'initial utility takeover outcome');
  assert.deepEqual(initial.outcomes.map(row => row.resolved), [true]);
  const detail = initial.outcomes[0].detail;
  assert.ok(detail === '收掉' || (windows && detail === '进程身份已变化，没收变号的进程'));
  assert.ok(backend.output().split(/\r?\n/).includes(`[window-processes] 窗口 Legacy (worker) pid=${legacy.root.pid} 会话=legacy-s：${detail}`));
  assert.match(backend.output(), new RegExp(`\\[recovery-block\\].*"phase":"${phase}".*"event":"end"`));
  if (windows) {
    assert.ok(legacy.branch.every(saved => !current.some(row => row.pid === saved.pid && row.birthTicks === saved.birthTicks)),
      'every identity in the original Windows tree is gone');
    const lines = backend.output().split('\n');
    const blockStart = lines.findIndex(line => line.startsWith('[recovery-block] ') && line.includes('"event":"start"'));
    const previous = lines.slice(0, blockStart).filter(line => line.startsWith('[window-process-trace] '));
    const completed = JSON.parse(previous.at(-1).slice('[window-process-trace] '.length));
    assert.equal(completed.method, 'beginTermination');
    assert.equal(completed.event, 'step-end', 'the real ender finished before the block and next read');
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

test('utility hung reader times out without losing the old identity', {
  skip: process.platform === 'linux' && 'Linux backend runs under Node, not the desktop App', timeout: 80000,
}, async t => {
  const f = fixture(t);
  const legacy = await legacyWindow(f, process.platform !== 'win32', {});
  const file = manifest(f, legacy);
  const original = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(f.faultFile, JSON.stringify('hang'));
  const backend = await f.launch('utility');
  t.after(() => t.diagnostic(backend.output()));
  utilityHost(backend, t);
  const limit = process.platform === 'win32' ? 10000 : 3000;
  await refused(backend, 'utility reader never answers', limit + 2000);
  const initial = await until(() => collection(backend), 'initial utility hung-reader outcome');
  assert.deepEqual(initial.outcomes.map(row => row.resolved), [false]);
  assert.ok(initial.elapsedMs >= limit - 200, `wait stopped too early: ${initial.elapsedMs}ms`);
  assert.ok(initial.elapsedMs <= limit + 2000, `wait did not expire: ${initial.elapsedMs}ms`);
  await retained(backend, legacy, file, original);
  assert.match(backend.output(), /Legacy.*认不出，没收/);
  assert.doesNotMatch(backend.output(), /\[window-signal\]/);
  const readers = await backend.call('readerPids');
  assert.ok(readers.length, 'a real hung external reader was started by the utility');
  if (process.platform !== 'win32') {
    await until(async () => !(await table()).some(row => readers.includes(row.pid) && !row.zombie), 'utility aborted reader is gone');
  }
  fs.unlinkSync(f.faultFile);
  const repaired = await backend.call('send', 'worker', 'repair utility reader');
  assert.ok(repaired.text.length >= 200000);
  await captureWindow(f, backend, 'worker');
  assert.equal(fs.existsSync(file), false, 'the repaired real consumer resolves the retained manifest');
});
