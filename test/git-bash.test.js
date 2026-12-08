const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const findGitBash = require('../kit/core/background/findGitBash');
const { ShellCommand } = require('../src/lib/shell-command');
const BackgroundTaskManager = require('../kit/core/background/task-manager');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'git-bash-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('Git Bash lookup uses ProgramFiles then ProgramFiles(x86) then PATH without a default location', t => {
  const directory = fixture(t);
  const env = { ProgramFiles: path.join(directory, 'program'), 'ProgramFiles(x86)': path.join(directory, 'x86'), Path: path.join(directory, 'bin') };
  const candidates = [path.join(env.ProgramFiles, 'Git', 'bin', 'bash.exe'), path.join(env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe'), path.join(env.Path, 'bash.exe')];
  for (const file of candidates) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'fixture');
  }
  const source = `console.log(require(${JSON.stringify(require.resolve('../kit/core/background/findGitBash'))})())`;
  for (const file of candidates) {
    const result = spawnSync(process.execPath, ['-e', source], { env, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), file);
    fs.unlinkSync(file);
  }
  const absent = spawnSync(process.execPath, ['-e', source], { env, encoding: 'utf8', windowsHide: true });
  assert.equal(absent.status, 1);
  assert.match(absent.stderr, /没找到 Git Bash.*https:\/\/git-scm.com\/download\/win/);
});

test('Windows missing Git Bash is a shared readable failure without a spawn, log handle or ledger task', { skip: process.platform !== 'win32' && 'native Windows shell start' }, async t => {
  const directory = fixture(t);
  const names = Object.keys(process.env).filter(key => ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'PATH'].includes(key.toUpperCase()));
  const saved = Object.fromEntries(names.map(key => [key, process.env[key]]));
  t.diagnostic('lookup keys before missing-shell fixture: ' + names.join(', '));
  for (const key of names) delete process.env[key];
  process.env.ProgramFiles = path.join(directory, 'absent-program');
  process.env['ProgramFiles(x86)'] = path.join(directory, 'absent-x86');
  process.env.PATH = path.join(directory, 'absent-path');
  t.after(() => {
    for (const key of Object.keys(process.env)) if (['PROGRAMFILES', 'PROGRAMFILES(X86)', 'PATH'].includes(key.toUpperCase())) delete process.env[key];
    Object.assign(process.env, saved);
  });
  let message;
  assert.throws(() => findGitBash(), error => {
    message = error.message;
    return /没找到 Git Bash.*https:\/\/git-scm.com\/download\/win/.test(message);
  });
  let spawned = 0;
  const spawn = () => { spawned += 1; throw new Error('missing shell must not spawn'); };
  const command = new ShellCommand({ command: 'printf never', cwd: directory, spawn });
  const done = once(command, 'done');
  command.start();
  const [result] = await done;
  assert.equal(result.error, message);
  assert.equal(result.exitCode, null);
  assert.match(result.formatted, /没找到 Git Bash/);
  const ledgerPath = path.join(directory, 'tasks.json');
  const logDirectory = path.join(directory, 'logs');
  const manager = new BackgroundTaskManager({ ledgerPath, logDirectory, cwd: directory, spawnProcess: spawn });
  let opened = 0;
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (...args) => { opened += 1; return open(...args); });
  await assert.rejects(manager.run({ command: 'printf never' }), error => error.message === message);
  assert.equal(spawned, 0);
  assert.equal(opened, 0);
  assert.deepEqual(manager.list(), []);
  assert.deepEqual(manager.ledger.read(), []);
  assert.equal(fs.existsSync(ledgerPath), false);
  assert.equal(fs.existsSync(logDirectory), false);
});

test('Windows failed background spawn reports the real error and closes the log handle before rejecting', { skip: process.platform !== 'win32' && 'native Windows failed spawn' }, async t => {
  const directory = fixture(t);
  const logDirectory = path.join(directory, 'logs');
  const manager = new BackgroundTaskManager({
    ledgerPath: path.join(directory, 'tasks.json'),
    logDirectory,
    cwd: directory,
    spawnProcess: () => spawn(path.join(directory, 'absent-command.exe'), [], { windowsHide: true }),
  });
  const opened = [];
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (...args) => {
    const fd = open(...args);
    if (args[1] === 'wx' && String(args[0]).startsWith(logDirectory + path.sep)) opened.push(fd);
    return fd;
  });
  await assert.rejects(manager.run({ command: 'printf never', waitSeconds: 0 }), { code: 'ENOENT' });
  assert.equal(opened.length, 1);
  assert.throws(() => fs.fstatSync(opened[0]), { code: 'EBADF' });
  assert.deepEqual(manager.list(), []);
  assert.deepEqual(manager.ledger.read(), []);
});
