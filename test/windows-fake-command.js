const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { after } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { createFakeClaude } = require('./fake-claude-exe');

let template;
let directory;
if (process.platform === 'win32') {
  after(() => { if (directory) fs.rmSync(directory, { recursive: true, force: true }); });
}

function createWindowsCommand(root, name, source) {
  if (!template) {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-command-template-'));
    template = createFakeClaude(directory, { name, source: '', ownedTree: true }).command;
  }
  const command = path.join(root, `${name}.exe`);
  fs.copyFileSync(template, command);
  fs.writeFileSync(path.join(root, `${name}.js`), source.replace(/^#![^\n]*\n/, ''));
  return command;
}

function normalCommandTimeoutMs(posixMs) {
  return process.platform === 'win32' ? 15_000 : posixMs;
}

async function assertWindowsCommandExited(command, pid) {
  if (process.platform !== 'win32') return;
  const child = JSON.parse(fs.readFileSync(`${command}.${pid}.child.json`, 'utf8'));
  assert.equal(child.pid, pid);
  assert.ok(Number.isInteger(child.nodePid) && child.nodePid > 0);
  const deadline = Date.now() + 5000;
  while (true) {
    try { process.kill(child.nodePid, 0); } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    if (Date.now() >= deadline) break;
    await delay(10);
  }
  assert.fail(`fake command ${pid} exited but its node child ${child.nodePid} is still alive`);
}

// win32 上窗口停法先经 PowerShell 读一次进程表才杀（kit/core/background/stopWindowsProcessTree.js），
// 测试机上读一次约 1 秒、几份并发更久，假子进程的 close 要到那之后才来。
const CLEANUP_SETTLE_MS = 15_000;

function createWindowsProcessTracker(t, command) {
  const entries = [];
  function track(child, origin) {
    if (process.platform !== 'win32') return child;
    const entry = { child, origin, closed: false };
    entry.done = new Promise(resolve => child.once('close', () => {
      entry.closed = true;
      resolve();
    }));
    entries.push(entry);
    return child;
  }
  if (process.platform === 'win32') {
    const execFile = childProcess.execFile;
    t.mock.method(childProcess, 'execFile', (file, ...args) => {
      const child = execFile(file, ...args);
      return file === command ? track(child, 'product execFile (including model lookup)') : child;
    });
  }
  async function wait(shutdown) {
    if (process.platform !== 'win32') return shutdown();
    let timer, stopped = false, waiting = '';
    try {
      await Promise.race([
        (async () => {
          await shutdown();
          for (const entry of entries) {
            await entry.done;
            if (stopped) return;
          }
          const prefix = `${path.basename(command)}.`;
          for (const name of fs.readdirSync(path.dirname(command))) {
            if (!name.startsWith(prefix) || !name.endsWith('.child.json')) continue;
            const child = JSON.parse(fs.readFileSync(path.join(path.dirname(command), name), 'utf8'));
            const entry = entries.find(row => row.child.pid === child.pid);
            const origin = entry?.origin || 'product in fixture owner';
            if (!entry) {
              waiting = `exe ${child.pid} (${origin})`;
              while (!stopped) {
                try { process.kill(child.pid, 0); } catch (error) {
                  if (error.code === 'ESRCH') break;
                  throw error;
                }
                await delay(10);
              }
            }
            if (stopped) return;
            waiting = `node ${child.nodePid} (launched by exe ${child.pid}, ${origin})`;
            await assertWindowsCommandExited(command, child.pid);
          }
        })(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const pending = entries.filter(entry => !entry.closed).map(entry =>
              `${entry.child.spawnfile === command ? 'exe' : 'node'} ${entry.child.pid} (${entry.origin}; close pending, exitCode=${entry.child.exitCode}, signal=${entry.child.signalCode})`);
            reject(new Error(`fixture process cleanup did not settle within ${CLEANUP_SETTLE_MS}ms: ${pending.join(', ') || waiting}`));
          }, CLEANUP_SETTLE_MS);
        }),
      ]);
    } finally {
      stopped = true;
      clearTimeout(timer);
    }
  }
  return { track, wait };
}

module.exports = { createWindowsCommand, assertWindowsCommandExited, createWindowsProcessTracker, normalCommandTimeoutMs };
