const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ClaudeExecutable = require('../src/lib/ClaudeExecutable');
const DesktopClaudeExecutable = require('../desktop/main/ClaudeExecutable');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-windows-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  for (const directory of [home, path.join(home, '.local', 'bin'), first, second]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  const write = (file, mode = 0o755) => fs.writeFileSync(file, '', { mode });
  const guard = access => (candidate) => {
    if (!String(candidate).startsWith(root)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return access(candidate, fs.constants.X_OK);
  };
  const locate = async ({ pathValue = second, platform = 'win32', shell = null, extra = {} } = {}) => {
    const env = { ...(pathValue === null ? {} : { PATH: pathValue }), ...(shell ? { SHELL: shell } : {}) };
    const options = { platform, env, homeDir: home, accessImpl: guard(fs.accessSync), ...extra };
    const backend = new ClaudeExecutable(options);
    const desktop = new DesktopClaudeExecutable(options);
    return { backend: await backend.locate(), desktop: await desktop.locate(), backendLocator: backend };
  };
  const windowsLocator = () => new ClaudeExecutable({
    platform: 'win32', env: { PATH: second }, homeDir: home, accessImpl: guard(fs.accessSync),
  });
  return { root, home, first, second, write, guard, locate, windowsLocator };
}

test('Windows lookup takes only claude.exe and both the backend and the desktop answer the same', async (t) => {
  const { home, first, second, write, locate } = fixture(t);

  write(path.join(second, 'claude.exe'));
  write(path.join(first, 'claude.cmd'));
  let found = await locate({ pathValue: `${first}${path.delimiter}${second}` });
  assert.equal(found.backend, path.join(second, 'claude.exe'), 'a PATH entry holding claude.cmd is skipped');
  assert.equal(found.desktop, found.backend, 'desktop agrees with the backend');

  fs.unlinkSync(path.join(first, 'claude.cmd'));
  for (const name of ['claude.cmd', 'claude.bat', 'claude.ps1', 'claude']) write(path.join(first, name));
  found = await locate({ pathValue: `${first}${path.delimiter}${second}` });
  assert.equal(found.backend, path.join(second, 'claude.exe'), 'cmd/bat/ps1 and extension-less claude are all skipped');
  assert.equal(found.desktop, found.backend);

  write(path.join(first, 'claude.exe'));
  found = await locate({ pathValue: `${first}${path.delimiter}${second}` });
  assert.equal(found.backend, path.join(first, 'claude.exe'), 'the first claude.exe on PATH wins');
  assert.equal(found.desktop, found.backend, 'desktop picks the same first claude.exe');
  fs.unlinkSync(path.join(first, 'claude.exe'));

  fs.rmSync(path.join(second, 'claude.exe'));
  found = await locate({ pathValue: `${first}${path.delimiter}${second}` });
  assert.equal(found.backend, null, 'no claude.exe anywhere and no fallback');
  assert.equal(found.desktop, found.backend);

  write(path.join(home, '.local', 'bin', 'claude.exe'));
  found = await locate({ pathValue: `${first}${path.delimiter}${second}` });
  assert.equal(found.backend, path.join(home, '.local', 'bin', 'claude.exe'), 'the user-profile fallback is used');
  assert.equal(found.desktop, found.backend);

  fs.unlinkSync(path.join(home, '.local', 'bin', 'claude.exe'));
  write(path.join(home, '.local', 'bin', 'claude'));
  found = await locate({ pathValue: `${first}${path.delimiter}${second}` });
  assert.equal(found.backend, null, 'the fallback without .exe is not a candidate on Windows');
  assert.equal(found.desktop, found.backend);
});

test('Windows lookup never starts a login shell, even with SHELL set', async (t) => {
  const { root, locate } = fixture(t);
  let shellCalls = 0;
  const found = await locate({
    pathValue: '', shell: '/fake/shell',
    extra: {
      accessImpl: candidate => {
        if (candidate === '/fake/shell') return;
        if (!String(candidate).startsWith(root)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return fs.accessSync(candidate, fs.constants.X_OK);
      },
      execFileImpl: (_shell, _args, _options, callback) => {
        shellCalls += 1;
        callback(Object.assign(new Error('missing'), { code: 'ENOENT' }));
      },
    },
  });
  assert.equal(found.backend, null);
  assert.equal(found.desktop, null);
  assert.equal(shellCalls, 0, 'SHELL is set (Git Bash) but no shell process is started');
});

test('Windows lookup answers null when aborted during the lookup', async (t) => {
  const { home, write, windowsLocator } = fixture(t);
  const fallback = path.join(home, '.local', 'bin', 'claude.exe');
  write(fallback);

  assert.equal(await windowsLocator().locate(), fallback, 'without cancelling the fallback is answered');

  const controller = new AbortController();
  const aborted = windowsLocator();
  const aborting = aborted.locate(controller.signal);
  controller.abort();
  assert.equal(await aborting, null, 'an abort in the same turn answers null');
  assert.equal(aborted.children.size, 0);
});

test('Windows lookup answers null when destroyed during the lookup', async (t) => {
  const { home, write, windowsLocator } = fixture(t);
  const fallback = path.join(home, '.local', 'bin', 'claude.exe');
  write(fallback);

  assert.equal(await windowsLocator().locate(), fallback, 'without cancelling the fallback is answered');

  const destroyed = windowsLocator();
  const destroying = destroyed.locate();
  destroyed.destroy();
  assert.equal(await destroying, null, 'a destroy during the lookup answers null');
  assert.equal(destroyed.children.size, 0);

  const early = windowsLocator();
  early.destroy();
  assert.equal(await early.locate(), null, 'a destroyed locator answers null');
});

test('POSIX lookup keeps the login shell and the Unix fallbacks', async (t) => {
  const { home, second, write } = fixture(t);
  const command = path.join(second, 'claude');
  write(command);

  const shellChild = new EventEmitter();
  const found = await new DesktopClaudeExecutable({
    platform: 'linux', env: { PATH: second, SHELL: '/fake/shell' }, homeDir: home,
    accessImpl: candidate => {
      if (candidate !== '/fake/shell' && candidate !== command) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    execFileImpl: (_shell, _args, _options, callback) => {
      callback(null, `${command}\n`);
      return shellChild;
    },
  }).locate();
  assert.equal(found, command, 'desktop still asks the login shell');

  const noShell = await new DesktopClaudeExecutable({
    platform: 'linux', env: { PATH: second, SHELL: '/fake/shell' }, homeDir: home,
    accessImpl: candidate => {
      if (candidate !== '/fake/shell') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    execFileImpl: (_shell, _args, _options, callback) => {
      callback(new Error('not found'));
      return shellChild;
    },
  }).locate();
  assert.equal(noShell, null, 'desktop has no PATH step on POSIX; a bare claude in PATH is not invented into one');

  const fallback = path.join(home, '.local', 'bin', 'claude');
  write(fallback);
  const viaFallback = await new DesktopClaudeExecutable({
    platform: 'linux', env: { SHELL: '/fake/shell' }, homeDir: home,
    accessImpl: candidate => {
      if (candidate !== '/fake/shell' && candidate !== fallback) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    execFileImpl: (_shell, _args, _options, callback) => {
      callback(new Error('not found'));
      return shellChild;
    },
  }).locate();
  assert.equal(viaFallback, fallback);
});