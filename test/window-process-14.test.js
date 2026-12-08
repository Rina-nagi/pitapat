'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { fixture, until, table, legacyWindow, captureWindow, manifest, collection, retained } = require('./window-process-fixture.cjs');

for (const fault of ['empty', 'interrupted']) {
  test(`a ${fault} process-table command is unreadable, not an absent predecessor`, { timeout: 80000 }, async t => {
    const f = fixture(t);
    const legacy = await legacyWindow(f, process.platform !== 'win32', {});
    const file = manifest(f, legacy);
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(f.faultFile, JSON.stringify(fault));
    const backend = await f.launch();
    t.after(() => t.diagnostic(backend.output()));
    await assert.rejects(backend.call('send', 'worker', 'must not replace an unknown predecessor'), /上一任窗口进程.*认不准/);
    const initial = await until(() => collection(backend), `${fault} process-table outcome`);
    assert.deepEqual(initial.outcomes.map(row => row.resolved), [false]);
    await retained(backend, legacy, file, original);
    assert.match(backend.output(), /Legacy.*认不出，没收/);
    assert.doesNotMatch(backend.output(), /\[window-signal\]/, 'unreadable predecessors receive no signals');
    if (process.platform !== 'win32' && fault === 'empty') {
      assert.match(backend.output(), /\[reader-close\] \{"code":0,"signal":null\}/, 'the empty reader really exited successfully');
    }
    fs.unlinkSync(f.faultFile);
    const result = await backend.call('send', 'worker', 'read actual process identities again');
    assert.ok(result.text.length >= 200000);
    await captureWindow(f, backend, 'worker');
    assert.equal(fs.existsSync(file), false);
  });
}

test('the native Windows reader keeps its own wall timeout and safely retains the predecessor after an eleven-second block', {
  skip: process.platform !== 'win32', timeout: 80000,
}, async t => {
  const f = fixture(t);
  const legacy = await legacyWindow(f, false, {});
  const file = manifest(f, legacy);
  const original = fs.readFileSync(file, 'utf8');
  Object.assign(f.recoveryFault, { phase: 'first', ms: 11000 });
  const backend = await f.launch();
  t.after(() => t.diagnostic(backend.output()));
  await assert.rejects(backend.call('startupSend'), /上一任窗口进程.*认不准/);
  const initial = await until(() => collection(backend), 'native Windows reader timeout outcome');
  assert.deepEqual(initial.outcomes.map(row => row.resolved), [false]);
  assert.match(initial.outcomes[0].detail, /Windows process-table.*timed out/);
  await retained(backend, legacy, file, original);
  assert.match(backend.output(), /Legacy.*认不出，没收/);
  assert.match(backend.output(), /\[recovery-block\].*"event":"end"/);
  const after = await table();
  assert.ok(legacy.branch.every(saved => after.some(row => row.pid === saved.pid && row.birthTicks === saved.birthTicks)),
    'the real Windows root and its descendants remain untouched');
});

test('waitForClose immediately cancels a hanging takeover without signalling or changing the predecessor record', {
  timeout: 80000,
}, async t => {
  const f = fixture(t);
  const legacy = await legacyWindow(f, process.platform !== 'win32', {});
  const file = manifest(f, legacy);
  const original = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(f.faultFile, JSON.stringify('hang'));
  const backend = await f.launch();
  t.after(() => t.diagnostic(backend.output()));
  await backend.call('closeTakeover');
  const initial = await until(() => collection(backend), 'cancelled takeover outcome');
  assert.deepEqual(initial.outcomes.map(row => row.resolved), [false]);
  await retained(backend, legacy, file, original);
  assert.doesNotMatch(backend.output(), /\[window-signal\]/, 'stop never signalled the old window');
  const readers = await backend.call('readerPids');
  if (process.platform !== 'win32') {
    await until(async () => !(await table()).some(row => readers.includes(row.pid) && !row.zombie), 'stop cancels the ps child');
  }
  fs.unlinkSync(f.faultFile);
});
