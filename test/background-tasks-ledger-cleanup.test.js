const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { waitFor } = require('./BackgroundTaskFixture');
const CommandProcesses = require('./command-processes');
const BackgroundLedger = require('../kit/core/background/ledger');
const cleanupBackgroundLedger = require('../kit/core/background/cleanup');

test('ledger cleanup claims the file before terminating a crash orphan', async (t) => {
  const processes = new CommandProcesses(t);
  const directory = processes.directory;
  const windows = process.platform === 'win32';
  const child = windows
    ? spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)', processes.marker], { windowsHide: true, stdio: 'ignore' })
    : spawn('/bin/sh', ['-lc', 'sleep 30'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { if (windows) child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); } catch {} });
  const file = path.join(directory, 'tasks.json');
  const ledger = new BackgroundLedger(file);
  ledger.write([{ id: '12345678-1234-1234-1234-123456789abc', pid: child.pid, startedAt: new Date().toISOString() }]);
  assert.equal(cleanupBackgroundLedger(file), 1);
  assert.deepEqual(ledger.read(), []);
  await waitFor(() => !processes.alive(child.pid));
});
