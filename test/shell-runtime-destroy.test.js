const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentManager } = require('../src/lib/agent-manager');
const { normalizeAgent } = require('../src/config');
const CommandProcesses = require('./command-processes');

test('AgentManager.destroyAll tears down a real shell child process', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-manager-destroy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const processes = new CommandProcesses(t);
  const cfg = normalizeAgent({ id: 'managed', transport: 'local', runner: 'claude', workDir: root });
  const manager = new AgentManager([cfg], { dataDir: root });
  const rt = manager.runtime('managed');
  rt.startShell(processes.command(`${processes.program('sleep')} 30`));
  const command = rt._activeShell;
  const processGroup = command._proc.pid;
  let running;
  if (process.platform === 'win32') await CommandProcesses.waitFor(() => (running = processes.count('sleep', processGroup)) === 1, 10000);
  else await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(process.platform === 'win32' ? running : processes.count('sleep', processGroup), 1);
  manager.destroyAll();
  let remaining;
  if (process.platform === 'win32') {
    await command._windowsStop;
    try { remaining = processes.finish().filter(row => row.name.toLowerCase() === 'sleep.exe').length; }
    catch (error) { if (command._stopError) error.message += `; ${command._stopError.message}`; throw error; }
  } else {
    await new Promise(resolve => setTimeout(resolve, 100));
    remaining = processes.count('sleep', processGroup);
  }
  assert.equal(remaining, 0, command._stopError?.message);
  assert.equal(rt._destroyed, true);
});
