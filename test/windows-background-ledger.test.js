const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const BackgroundLedger = require('../kit/core/background/ledger');
const WindowsProcessIdentity = require('../kit/core/background/WindowsProcessIdentity');
const readWindowsProcessGroup = require('../kit/core/background/readWindowsProcessGroup');
const runWindowsStepsAsync = require('../kit/core/background/runWindowsStepsAsync');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { normalizeAgent } = require('../src/config');

test('background ledger reads old entries, pending and known Windows groups, rejecting extra or incomplete fields', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-ledger-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const ledger = new BackgroundLedger(path.join(directory, 'tasks.json'));
  const original = { id: crypto.randomUUID(), pid: 123456, startedAt: new Date().toISOString() };
  ledger.write([original]);
  assert.deepEqual(ledger.read(), [original]);
  const pending = { ...original, windowsGroupId: null, windowsMarker: crypto.randomUUID() };
  ledger.write([pending]);
  assert.deepEqual(ledger.read(), [pending]);
  const known = { ...pending, windowsGroupId: 123 };
  ledger.write([known]);
  assert.deepEqual(ledger.read(), [known]);
  for (const invalid of [{ ...known, extra: true }, { ...known, windowsGroupId: 0 }, { ...original, windowsGroupId: 123 }]) {
    ledger.write([invalid]);
    assert.throws(() => ledger.read(), /invalid task/);
  }
});

test('Windows identity remains unknown until its own complete file, and close releases an unwritten startup', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-identity-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const identity = new WindowsProcessIdentity(directory, crypto.randomUUID());
  t.after(() => identity.dispose());
  assert.equal(identity.record.windowsGroupId, null);
  fs.writeFileSync(identity.file, '123\n456\n123 (bash) S 1 123 123 0\n');
  assert.equal(identity.record.windowsGroupId, 123);
  assert.deepEqual(await identity.ready, { groupId: 123, winpid: 456 });
  assert.equal(identity.record.windowsMarker, identity.marker);
  const startup = new WindowsProcessIdentity(directory, crypto.randomUUID());
  startup.close();
  assert.equal(await startup.ready, null);
  startup.dispose();
});

test('directory notifications publish only the own complete Windows identity file', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-identity-events-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let changed;
  t.mock.method(fs, 'watch', (_directory, listener) => {
    changed = listener;
    return { close() {} };
  });
  const identity = new WindowsProcessIdentity(directory, crypto.randomUUID());
  t.after(() => identity.dispose());
  const other = WindowsProcessIdentity.filePath(directory, crypto.randomUUID());
  fs.writeFileSync(other, '789\n987\n789 (bash) S 1 789 789 0\n');
  changed('change', path.basename(directory));
  assert.equal(identity.record.windowsGroupId, null);
  fs.writeFileSync(identity.file, '123\n');
  changed('change', path.basename(directory));
  assert.equal(identity.record.windowsGroupId, null);
  fs.writeFileSync(identity.file, '123\n456\n123 (bash) S 1 123 123 0\n');
  changed('change', path.basename(directory));
  assert.deepEqual(await identity.ready, { groupId: 123, winpid: 456 });
});

test('group reader failures do not disclose ownership proof from inherited Bash tracing', {
  skip: process.platform === 'win32' && 'POSIX ps rejects the Windows option to force a real reader failure',
}, async () => {
  const previous = process.env.SHELLOPTS;
  const marker = crypto.randomUUID();
  process.env.SHELLOPTS = 'xtrace';
  try {
    await assert.rejects(runWindowsStepsAsync(readWindowsProcessGroup('/bin/bash', 999999, marker)), error => (
      error.message.includes('Windows process-group read failed')
      && !error.message.includes(marker) && !error.message.includes('MOUSECREW_COMMAND_TOKEN=')
    ));
  } finally {
    if (previous === undefined) delete process.env.SHELLOPTS;
    else process.env.SHELLOPTS = previous;
  }
});

test('runtime cleanup warning follows the existing log event without logging a command or ownership proof', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'background-warning-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const runtime = new AgentRuntime(normalizeAgent({ id: 'cleanup-warning', runner: 'pi', transport: 'local', workDir: directory }), { dataDir: directory });
  t.after(() => runtime.destroy());
  const message = `后台命令 ${crypto.randomUUID()}：Windows 组 123 的成员 456（Windows 789）证明不了属于这条命令，不收`;
  t.mock.method(runtime.runner, 'cleanupBackground', onWarning => { onWarning(message); return 0; });
  const events = [];
  runtime.on('log', event => events.push(event));
  runtime._cleanupBackground();
  assert.deepEqual(events, [{ kind: 'log', message }]);
});
