const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const TerminalService = require('../desktop/main/TerminalService');
const WindowsTerminalEnvironment = require('../desktop/main/WindowsTerminalEnvironment');
const WindowsTerminalShell = require('../desktop/main/WindowsTerminalShell');

const ROOT = path.join(__dirname, '..');

class FakePty {
  constructor(pid) {
    this.pid = pid;
    this.writes = [];
    this.resizes = [];
    this.kills = 0;
    this.signals = [];
    this.pauses = 0;
    this.resumes = 0;
    this.dataListeners = [];
    this.exitListeners = [];
    this.exited = false;
  }

  onData(listener) {
    this.dataListeners.push(listener);
    return { dispose: () => { this.dataListeners = this.dataListeners.filter(item => item !== listener); } };
  }

  onExit(listener) {
    this.exitListeners.push(listener);
    return { dispose: () => { this.exitListeners = this.exitListeners.filter(item => item !== listener); } };
  }

  emitData(data) {
    for (const listener of [...this.dataListeners]) listener(data);
  }

  emitExit(exitCode = 0, signal = 0) {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.exitListeners]) listener({ exitCode, signal });
  }

  write(data) { this.writes.push(data); }
  resize(cols, rows) { this.resizes.push([cols, rows]); }
  pause() { this.pauses += 1; }
  resume() { this.resumes += 1; }
  kill(signal) { this.kills += 1; this.signals.push(signal); this.emitExit(0, 1); }
}

function mainWindow() {
  const window = new EventEmitter();
  const contents = new EventEmitter();
  contents.mainFrame = {};
  contents.isDestroyed = () => false;
  window.webContents = contents;
  window.isDestroyed = () => false;
  return window;
}

function fixture(t, overrides = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-terminal-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = path.join(home, 'workspace');
  fs.mkdirSync(cwd);
  const window = mainWindow();
  const events = [];
  const spawns = [];
  const ptys = [];
  const spawnTerminal = overrides.spawnTerminal || ((...args) => {
    spawns.push(args);
    const pty = new FakePty(4000 + ptys.length);
    ptys.push(pty);
    return pty;
  });
  const service = new TerminalService({
    spawnTerminal,
    mainWindow: () => window,
    sendEvent: event => events.push(event),
    homeDir: home,
    platform: overrides.platform || 'darwin',
    readWindowsEnvironment: overrides.readWindowsEnvironment,
    windowsShellExists: overrides.windowsShellExists,
    remoteTerminal: overrides.remoteTerminal || (() => {
      throw new Error('unexpected remote terminal');
    }),
    env: overrides.env || {
      HOME: home,
      USER: 'desktop-user',
      LOGNAME: 'desktop-user',
      SHELL: '/bin/zsh',
      PATH: `/app/node_modules/.bin:${process.env.PATH}`,
      LANG: 'en_US.UTF-8',
      LC_CTYPE: 'UTF-8',
      TMPDIR: os.tmpdir(),
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      npm_config_cache: '/private/npm',
      MOUSECREW_CONFIG: '/private/config',
      ELECTRON_RUN_AS_NODE: '1',
      NODE_OPTIONS: '--require private',
      INIT_CWD: '/app',
    },
  });
  const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
  return { service, home, cwd, window, event, events, spawns, ptys };
}

function code(error, expected) {
  assert.equal(error.code, expected);
  return true;
}

test('terminal opens only the login shell at device home with a clean user environment', (t) => {
  const state = fixture(t);
  const opened = state.service.open(state.event, {
    scope: 'device',
    cwd: state.cwd,
    cols: 120,
    rows: 40,
    command: '/bin/not-allowed',
    args: ['--not-allowed'],
    env: { PRIVATE: 'not-allowed' },
  });

  assert.equal(opened.cwd, state.home);
  assert.equal(opened.shell, '/bin/zsh');
  assert.equal(opened.deviceId, 'local');
  assert.equal(typeof opened.id, 'string');
  assert.deepEqual(state.spawns[0].slice(0, 2), ['/bin/zsh', ['-l']]);
  assert.equal(state.spawns[0][2].cwd, state.home);
  assert.equal(state.spawns[0][2].cols, 120);
  assert.equal(state.spawns[0][2].rows, 40);
  assert.equal(state.spawns[0][2].name, 'xterm-256color');
  const childEnv = state.spawns[0][2].env;
  assert.equal(childEnv.HOME, state.home);
  assert.equal(childEnv.TERM, 'xterm-256color');
  assert.equal(childEnv.SSH_AUTH_SOCK, '/tmp/ssh-agent.sock');
  assert.equal(childEnv.LANG, 'en_US.UTF-8');
  assert.equal(childEnv.LC_CTYPE, 'UTF-8');
  assert.equal(childEnv.PATH.includes('node_modules/.bin'), false);
  for (const name of ['npm_config_cache', 'MOUSECREW_CONFIG', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'INIT_CWD', 'PRIVATE']) {
    assert.equal(Object.hasOwn(childEnv, name), false, name);
  }

  const file = path.join(state.home, 'file');
  fs.writeFileSync(file, 'not a directory');
  for (const cwd of [undefined, null, '', file, path.join(state.home, 'missing')]) {
    assert.throws(() => state.service.open(state.event, { cwd, cols: 80, rows: 24 }),
      error => code(error, 'forbidden'));
  }
  assert.equal(state.spawns.length, 1);
});

test('Windows remote terminal keeps only the connection PATH and closes by device', async t => {
  const state = fixture(t, {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows', Path: 'C:\\old', USERPROFILE: 'C:\\Users\\test' },
    readWindowsEnvironment: () => { throw new Error('unavailable'); },
    remoteTerminal: () => ({ executable: 'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
      args: ['-tt', '--', 'mouse'], environmentPath: 'C:\\ssh' }),
  });
  state.service.open(state.event, { deviceId: 'one', cols: 80, rows: 24 });
  state.service.open(state.event, { deviceId: 'two', cols: 80, rows: 24 });
  const environment = state.spawns[0][2].env;
  assert.deepEqual(Object.keys(environment).filter(key => key.toUpperCase() === 'PATH'), ['PATH']);
  assert.equal(environment.PATH, 'C:\\ssh');
  await state.service.closeDevice('one');
  assert.equal(state.ptys[0].kills, 1);
  assert.equal(state.ptys[1].kills, 0);
  await state.service.destroy();
});

test('local device terminal explicitly requests the main-owned home, never a renderer directory', (t) => {
  const state = fixture(t);
  for (const cwd of [undefined, state.cwd, '/renderer-cannot-choose-home']) {
    const opened = state.service.open(state.event, { scope: 'device', cwd, cols: 80, rows: 24 });
    assert.equal(opened.cwd, state.home);
    assert.equal(opened.deviceId, 'local');
    assert.deepEqual(state.spawns.at(-1).slice(0, 2), ['/bin/zsh', ['-l']]);
    assert.equal(state.spawns.at(-1)[2].cwd, state.home);
    assert.equal(state.spawns.at(-1)[2].env.HOME, state.home);
  }
  for (const scope of [undefined, 'window', true, 'home']) {
    assert.throws(() => state.service.open(state.event, { scope, cwd: state.cwd, cols: 80, rows: 24 }), error => code(error, 'forbidden'));
  }
  assert.equal(state.spawns.length, 3);
});

test('unavailable device home is not reported as a missing workspace', (t) => {
  const state = fixture(t), file = path.join(state.home, 'file');
  fs.writeFileSync(file, 'not a directory');
  for (const home of [path.join(state.home, 'missing'), file]) {
    state.service.homeDir = home;
    assert.throws(() => state.service.open(state.event, { scope: 'device', cwd: state.cwd, cols: 80, rows: 24 }), error => {
      assert.match(error.message, /家目录/); assert.doesNotMatch(error.message, /工位/);
      return code(error, 'home_unavailable');
    });
  }
  assert.equal(state.spawns.length, 0);
});

test('remote terminal uses device home and refuses every renderer cwd before delegation', (t) => {
  const requests = [];
  const state = fixture(t, {
    remoteTerminal(event, deviceId, cwd) {
      requests.push({ event, deviceId, cwd });
      return {
        executable: '/test/fake-ssh-bin/ssh',
        environmentPath: '/test/fake-ssh-bin:/usr/bin:/bin',
        args: ['-tt', '--', 'fake-device', 'remote-login'],
      };
    },
  });
  const cwd = "/remote/missing here/'quoted';$(still-a-path)`literal`";
  for (const supplied of [cwd, '', null]) assert.throws(() => state.service.open(state.event, {
    deviceId: 'remote-one', cwd: supplied, cols: 100, rows: 30,
  }), error => code(error, 'forbidden'));
  assert.equal(requests.length, 0); assert.equal(state.spawns.length, 0);
  const opened = state.service.open(state.event, { deviceId: 'remote-one', cols: 100, rows: 30 });

  assert.equal(opened.cwd, '');
  assert.equal(opened.shell, null);
  assert.equal(opened.deviceId, 'remote-one');
  assert.deepEqual(requests, [{ event: state.event, deviceId: 'remote-one', cwd: undefined }]);
  assert.deepEqual(state.spawns[0].slice(0, 2), [
    '/test/fake-ssh-bin/ssh', ['-tt', '--', 'fake-device', 'remote-login'],
  ]);
  assert.equal(state.spawns[0][2].cwd, state.home);
  assert.equal(state.spawns[0][2].env.PATH, '/test/fake-ssh-bin:/usr/bin:/bin');

  const defaultCwd = state.service.open(state.event, {
    deviceId: 'remote-one', cols: 80, rows: 24,
  });
  assert.equal(defaultCwd.cwd, '');
  assert.equal(requests[1].cwd, undefined);
  assert.equal(state.spawns[1][2].cwd, state.home);

  state.service.write(state.event, opened.id, 'pwd\r');
  state.service.resize(state.event, opened.id, 120, 44);
  assert.deepEqual(state.ptys[0].writes, ['pwd\r']);
  assert.deepEqual(state.ptys[0].resizes, [[120, 44]]);
  state.ptys[0].emitExit(255, 0);
  assert.deepEqual(state.events, [{
    id: opened.id, type: 'exit', exitCode: 255, signal: 0,
  }]);
});

test('offline and unknown remote devices fail before terminal spawn', (t) => {
  for (const expected of ['device_offline', 'unknown_device']) {
    const state = fixture(t, {
      remoteTerminal() {
        const error = new Error(expected);
        error.code = expected;
        throw error;
      },
    });
    assert.throws(() => state.service.open(state.event, {
      deviceId: `remote-${expected}`, cols: 80, rows: 24,
    }), error => code(error, expected));
    assert.equal(state.spawns.length, 0);
  }
});

test('terminal maps spawn failures to a stable Chinese error', (t) => {
  const state = fixture(t, {
    spawnTerminal() { throw new Error('posix_spawnp failed.'); },
  });
  assert.throws(
    () => state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 }),
    (error) => {
      code(error, 'spawn_failed');
      assert.match(error.message, /无法启动终端程序.*\/bin\/zsh/);
      assert.doesNotMatch(error.message, /posix_spawnp/);
      return true;
    },
  );
});

test('terminal routes input, resize, data and one exit event to the owning id', async (t) => {
  const state = fixture(t);
  const first = state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 });
  const second = state.service.open(state.event, { scope: 'device', cols: 90, rows: 30 });
  state.service.write(state.event, first.id, '\u0003');
  state.service.resize(state.event, first.id, 132, 43);
  assert.deepEqual(state.ptys[0].writes, ['\u0003']);
  assert.deepEqual(state.ptys[0].resizes, [[132, 43]]);

  state.ptys[0].emitData('第一段');
  state.ptys[1].emitData('second');
  state.ptys[0].emitData('第二段');
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(state.events.slice(0, 2), [
    { id: first.id, type: 'data', data: '第一段第二段' },
    { id: second.id, type: 'data', data: 'second' },
  ]);

  state.ptys[0].emitExit(7, 15);
  state.ptys[0].emitExit(8, 9);
  assert.deepEqual(state.events.at(-1), {
    id: first.id, type: 'exit', exitCode: 7, signal: 15,
  });
  assert.equal(state.events.filter(event => event.id === first.id && event.type === 'exit').length, 1);
  assert.throws(() => state.service.write(state.event, first.id, 'after'),
    error => code(error, 'unknown_terminal'));
  assert.throws(() => state.service.resize(state.event, 'missing', 80, 24),
    error => code(error, 'unknown_terminal'));
  state.service.close(state.event, first.id);
  state.service.close(state.event, first.id);
  assert.equal(state.ptys[0].kills, 0);
});

test('terminal caps concurrent sessions and frees the slot after close', (t) => {
  const state = fixture(t, {
    remoteTerminal: () => ({
      executable: '/usr/bin/ssh', environmentPath: '/usr/bin:/bin', args: ['remote'],
    }),
  });
  const opened = Array.from({ length: 8 }, (_, index) => state.service.open(state.event, {
    ...(index % 2 ? { deviceId: 'remote-one' } : { scope: 'device' }),
    cols: 80,
    rows: 24,
  }));
  assert.throws(() => state.service.open(state.event, { cwd: state.cwd, cols: 80, rows: 24 }),
    error => code(error, 'too_many'));
  state.service.close(state.event, opened[3].id);
  assert.equal(state.ptys[3].kills, 1);
  assert.doesNotThrow(() => state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 }));
});

test('terminal close keeps its slot and escalates the shell until native exit', async (t) => {
  const state = fixture(t);
  const opened = state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 });
  state.ptys[0].kill = function ignoreSignal(signal) {
    this.kills += 1;
    this.signals.push(signal);
  };
  const close = state.service.close(state.event, opened.id);
  let resolved = false;
  close.then(() => { resolved = true; });
  assert.equal(state.service.close(state.event, opened.id), close);

  for (let index = 0; index < 7; index += 1) {
    state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 });
  }
  assert.throws(() => state.service.open(state.event, { cwd: state.cwd, cols: 80, rows: 24 }),
    error => code(error, 'too_many'));

  assert.deepEqual(state.ptys[0].signals, ['SIGHUP']);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.deepEqual(state.ptys[0].signals, ['SIGHUP', 'SIGTERM']);
  assert.equal(resolved, false);
  assert.equal(state.events.length, 0);
  assert.equal(state.service.terminals.has(opened.id), true);

  await new Promise(resolve => setTimeout(resolve, 120));
  assert.deepEqual(state.ptys[0].signals, ['SIGHUP', 'SIGTERM', 'SIGKILL']);
  assert.equal(resolved, false);
  assert.equal(state.events.length, 0);
  assert.equal(state.service.terminals.has(opened.id), true);

  state.ptys[0].emitExit(0, 9);
  await close;
  await state.service.close(state.event, opened.id);
  assert.equal(resolved, true);
  assert.equal(state.service.terminals.has(opened.id), false);
  assert.doesNotThrow(() => (
    state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 })
  ));
  assert.deepEqual(state.events, [{
    id: opened.id, type: 'exit', exitCode: 0, signal: 9,
  }]);
});

test('terminal destroy waits for a close already awaiting native exit', async (t) => {
  const state = fixture(t);
  const opened = state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 });
  state.ptys[0].kill = function ignoreSignal(signal) {
    this.kills += 1;
    this.signals.push(signal);
  };
  const close = state.service.close(state.event, opened.id);
  const destroy = state.service.destroy();
  let closeResolved = false;
  let destroyResolved = false;
  close.then(() => { closeResolved = true; });
  destroy.then(() => { destroyResolved = true; });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(closeResolved, false);
  assert.equal(destroyResolved, false);
  assert.equal(state.service.terminals.has(opened.id), true);
  state.ptys[0].emitExit(0, 1);
  await Promise.all([close, destroy]);
  assert.equal(closeResolved, true);
  assert.equal(destroyResolved, true);
  assert.equal(state.service.terminals.has(opened.id), false);
  assert.equal(state.events.length, 0);
});

test('terminal close clears a continuation discovered after the last signal before the shell', async (t) => {
  const state = fixture(t);
  const opened = state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 });
  let firstAlive = true;
  let secondAlive = false;
  const firstPid = state.ptys[0].pid + 1;
  const secondPid = state.ptys[0].pid + 2;
  const childSignals = [];
  state.ptys[0].terminalPids = () => {
    if (firstAlive) return [firstPid];
    if (secondAlive) return [secondPid];
    return [];
  };
  state.ptys[0].signalPids = (pids, signal) => {
    childSignals.push([pids, signal]);
    if (signal === 'SIGKILL' && pids[0] === firstPid) {
      firstAlive = false;
      secondAlive = true;
    } else if (signal === 'SIGKILL' && pids[0] === secondPid) {
      secondAlive = false;
    }
  };
  const close = state.service.close(state.event, opened.id);
  let resolved = false;
  close.then(() => { resolved = true; });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(firstAlive, true);
  assert.deepEqual(childSignals, [[[firstPid], 'SIGHUP']]);
  assert.deepEqual(state.ptys[0].signals, []);
  assert.equal(resolved, false);
  assert.equal(state.service.terminals.has(opened.id), true);
  assert.equal(state.events.length, 0);

  await close;
  assert.deepEqual(childSignals, [
    [[firstPid], 'SIGHUP'],
    [[firstPid], 'SIGTERM'],
    [[firstPid], 'SIGKILL'],
    [[secondPid], 'SIGKILL'],
  ]);
  assert.equal(firstAlive, false);
  assert.equal(secondAlive, false);
  assert.deepEqual(state.ptys[0].signals, ['SIGHUP']);
  assert.equal(resolved, true);
  assert.equal(state.service.terminals.has(opened.id), false);
  assert.deepEqual(state.events, [{
    id: opened.id, type: 'exit', exitCode: 0, signal: 1,
  }]);
});

test('terminal reports a shell that exits on its own without chasing former terminal processes', (t) => {
  const state = fixture(t);
  const opened = state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 });
  let queries = 0;
  state.ptys[0].terminalPids = () => {
    queries += 1;
    return [state.ptys[0].pid + 1];
  };

  state.ptys[0].emitExit(0, 0);
  assert.equal(queries, 0);
  assert.deepEqual(state.ptys[0].signals, []);
  assert.equal(state.service.terminals.has(opened.id), false);
  assert.deepEqual(state.events, [{
    id: opened.id, type: 'exit', exitCode: 0, signal: 0,
  }]);
});

test('terminal close bounds an unkillable child before closing the pty', async (t) => {
  const state = fixture(t);
  const opened = state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 });
  const childSignals = [];
  state.ptys[0].terminalPids = () => [state.ptys[0].pid + 1];
  state.ptys[0].signalPids = (_pids, signal) => { childSignals.push(signal); };

  const startedAt = Date.now();
  await state.service.close(state.event, opened.id);
  const elapsedMs = Date.now() - startedAt;

  assert.deepEqual(childSignals.slice(0, 3), ['SIGHUP', 'SIGTERM', 'SIGKILL']);
  assert.ok(childSignals.length > 3);
  assert.equal(childSignals.slice(2).every(signal => signal === 'SIGKILL'), true);
  assert.deepEqual(state.ptys[0].signals, ['SIGHUP']);
  assert.ok(elapsedMs >= 450, `closed too early after ${elapsedMs}ms`);
  assert.ok(elapsedMs < 1000, `did not honor the close limit after ${elapsedMs}ms`);
});

test('terminal batches output and pauses the pty while its bounded queue drains', async (t) => {
  const state = fixture(t);
  const opened = state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 });
  const burst = '界'.repeat(300_000);
  state.ptys[0].emitData(burst);
  assert.equal(state.ptys[0].pauses, 1);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(state.ptys[0].resumes, 1);
  assert.equal(state.events.length, 1);
  assert.equal(state.events[0].id, opened.id);
  assert.equal(state.events[0].data, burst);
});

test('terminal rejects every command outside the main window and never starts a pty', (t) => {
  const state = fixture(t);
  const outside = { sender: new EventEmitter(), senderFrame: {} };
  const calls = [
    () => state.service.open(outside, { cwd: state.cwd, cols: 80, rows: 24 }),
    () => state.service.write(outside, 'id', 'text'),
    () => state.service.resize(outside, 'id', 80, 24),
    () => state.service.close(outside, 'id'),
  ];
  for (const call of calls) assert.throws(call, error => code(error, 'forbidden'));
  const subframe = { sender: state.window.webContents, senderFrame: {} };
  assert.throws(() => state.service.open(subframe, { cwd: state.cwd, cols: 80, rows: 24 }),
    error => code(error, 'forbidden'));
  assert.equal(state.ptys.length, 0);
  assert.equal(state.events.length, 0);
});

for (const [name, close] of [
  ['main-window reload', state => state.window.webContents.emit('did-start-navigation', {}, '', false, true)],
  ['main-window close', state => state.window.emit('closed')],
  ['renderer crash', state => state.window.webContents.emit('render-process-gone')],
  ['App shutdown', state => state.service.destroy()],
]) {
  test(`${name} closes every terminal without leaking output events`, (t) => {
    const state = fixture(t);
    const first = state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 });
    const second = state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 });
    close(state);
    assert.deepEqual(state.ptys.map(pty => pty.kills), [1, 1]);
    assert.equal(state.events.length, 0);
    assert.throws(() => state.service.write(state.event, first.id, 'x'),
      error => code(error, 'unknown_terminal'));
    assert.throws(() => state.service.resize(state.event, second.id, 80, 24),
      error => code(error, 'unknown_terminal'));
  });
}

test('preload exposes cloneable terminal replies and removable subscription', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'desktop', 'preload', 'index.js'), 'utf8');
  const invocations = [];
  const listeners = new Map();
  const removed = [];
  let api;
  vm.runInNewContext(source, {
    Error,
    TypeError,
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
      ipcRenderer: {
        invoke: async (...args) => {
          invocations.push(args);
          if (args[0] === 'terminal:resize') {
            return { ok: false, error: { code: 'unknown_terminal', message: '终端不存在' } };
          }
          return { ok: true, value: args[0] === 'terminal:open' ? { id: 'term-1' } : undefined };
        },
        on: (channel, listener) => listeners.set(channel, listener),
        removeListener: (...args) => removed.push(args),
      },
    }),
  });

  assert.deepEqual(await api.openTerminal({ cwd: '/work', cols: 80, rows: 24 }), {
    ok: true, value: { id: 'term-1' },
  });
  assert.deepEqual(await api.writeTerminal('term-1', '\u001b[A'), { ok: true, value: undefined });
  assert.deepEqual(await api.resizeTerminal('missing', 100, 30), {
    ok: false, error: { code: 'unknown_terminal', message: '终端不存在' },
  });
  assert.deepEqual(await api.closeTerminal('term-1'), { ok: true, value: undefined });
  assert.deepEqual(invocations, [
    ['terminal:open', { cwd: '/work', cols: 80, rows: 24 }],
    ['terminal:write', 'term-1', '\u001b[A'],
    ['terminal:resize', 'missing', 100, 30],
    ['terminal:close', 'term-1'],
  ]);

  let received;
  const unsubscribe = api.onTerminalEvent(event => { received = event; });
  listeners.get('terminal:event')({}, { id: 'term-1', type: 'data', data: 'hello' });
  assert.deepEqual(received, { id: 'term-1', type: 'data', data: 'hello' });
  unsubscribe();
  assert.equal(removed[0][0], 'terminal:event');
  assert.throws(() => api.onTerminalEvent(null), /callback must be a function/);
});

test('desktop main owns terminal IPC, sends events only to its window, and destroys the service', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'desktop', 'main', 'index.js'), 'utf8');
  const handlers = new Map();
  const appListeners = new Map();
  const sent = [];
  let ready;
  let terminal;
  let terminalOptions;
  let devices;
  let quitCalls = 0;
  const contents = { send: (...args) => sent.push(args), isDestroyed: () => false };
  class Server {
    constructor() { this.window = { webContents: contents, isDestroyed: () => false }; }
    connection() { return {}; }
    async prepare() {}
    launch() {}
    stop() {}
  }
  class Terminals {
    constructor(options) { terminalOptions = options; terminal = this; this.calls = []; this.destroyed = 0; }
    open(...args) { this.calls.push(['open', ...args]); return { id: 'one' }; }
    write(...args) { this.calls.push(['write', ...args]); }
    resize(...args) { this.calls.push(['resize', ...args]); }
    close(...args) { this.calls.push(['close', ...args]); }
    closeDevice(...args) { this.calls.push(['closeDevice', ...args]); }
    destroy() { this.destroyed += 1; }
  }
  class Devices {
    setLinkService() {}
    setMemberKeyStore() {}
    constructor() { devices = this; this.destroyed = 0; }
    hubDevices() { return []; }
    removeDevice() { return Promise.resolve(); }
    setDeviceEnabled(_event, id, enabled) { return Promise.resolve({ id, enabled }); }
    terminalConnection(...args) {
      this.terminalArgs = args;
      return { executable: '/ssh', environmentPath: '/ssh-bin', args: [] };
    }
    destroy() { this.destroyed += 1; }
  }
  class Browser { getState() {} show() {} hide() {} setBounds() {} navigate() {} back() {} destroy() {} }
  class Inert { cancelCompression() {} }
  const electron = {
    app: {
      setName() {},
      setPath() {},
      setAboutPanelOptions() {},
      requestSingleInstanceLock: () => true,
      whenReady: () => ({ then: callback => { ready = callback; } }),
      getPath: name => name === 'home' ? '/tmp/mousecrew-home' : '/tmp/user-data',
      getVersion: () => '0.2.0',
      on: (event, listener) => appListeners.set(event, listener),
      quit() { quitCalls += 1; },
    },
    dialog: {},
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    Menu: { setApplicationMenu() {} },
    shell: {},
    WebContentsView: class {},
  };
  const modules = {
    'node:fs': { mkdirSync() {} },
    './AppIdentity': require('../desktop/main/AppIdentity'),
    './AppLoginItem': class { sync() {} read() {} set() {} },
    './registerAppSettingsHandlers': require('../desktop/main/registerAppSettingsHandlers'),
    './appInstallVersion': require('../desktop/main/appInstallVersion'),
    './AvatarImageConverter': Inert,
    './BrowserController': Browser,
    './buildMenu': () => null,
    './prepareUserDataDirectory': () => {},
    '../../kit/import/buildCompressPrompt': () => '',
    './ClaudeCompressor': Inert,
    './ClaudeExecutable': Inert,
    './DeviceLoginLink': Inert,
    './DeviceRegistry': Inert,
    './DeviceService': Devices,
    './RemoteBackendInstaller': Inert,
    './registerDeviceHandlers': require('../desktop/main/registerDeviceHandlers'),
    './registerLoginLinkHandlers': require('../desktop/main/registerLoginLinkHandlers'),
    './registerProfileHandlers': require('../desktop/main/registerProfileHandlers'),
    './registerCallHandlers': require('../desktop/main/registerCallHandlers'),
    './openMicrophoneSettings': require('../desktop/main/openMicrophoneSettings'),
    './microphoneAccess': require('../desktop/main/microphoneAccess'),
    './CallWindow': class { devicesChanged() {} hangUp() {} },
    './CallCapsule': Inert,
    './CallMini': Inert,
    './CallNotch': Inert,
    './ImportService': Inert,
    './PiCompressor': Inert,
    './ConversationExport': Inert,
    './HubService': Inert,
    './DeviceLinkService': class { setMemberOffer() {} },
    './MemberOfferService': Inert,
    './MemberKeyStore': Inert,
    './MemberDeviceSync': Inert,
    './KimiCuInstaller': Inert,
    './AppUpdates': class { snapshot() { return { supported: true, state: 'idle', version: null, error: null }; } check() {} start() {} },
    './ProfileService': Inert,
    './PhoneServe': Inert,
    './RemotePhoneDoor': class { changed() {} remove() {} },
    './findOpenPort': () => {},
    './browserIpc': (ipc, browser) => {
      for (const channel of ['browser:get-state', 'browser:show', 'browser:hide', 'browser:set-bounds', 'browser:capture-preview', 'browser:navigate', 'browser:back', 'browser:reload', 'browser:stop']) {
        ipc.handle(channel, () => browser);
      }
    },
    './TailscalePeers': Inert,
    './ServerProcess': Server,
    './TerminalService': Terminals,
  };
  vm.runInNewContext(source, {
    URL,
    process: { env: { SHELL: '/bin/zsh' } },
    require: specifier => specifier === 'electron' ? electron : (modules[specifier] || require(specifier)),
  });
  await ready();

  const event = { sender: contents };
  assert.deepEqual(await handlers.get('terminal:open')(event, { cwd: '/work' }), {
    ok: true, value: { id: 'one' },
  });
  await handlers.get('terminal:write')(event, 'one', 'x');
  await handlers.get('terminal:resize')(event, 'one', 80, 24);
  await handlers.get('terminal:close')(event, 'one');
  assert.deepEqual(terminal.calls.map(call => call[0]), ['open', 'write', 'resize', 'close']);
  assert.deepEqual(terminalOptions.remoteTerminal(event, 'remote-one', '/work'), {
    executable: '/ssh', environmentPath: '/ssh-bin', args: [],
  });
  assert.deepEqual(devices.terminalArgs, [event, 'remote-one', '/work']);
  await handlers.get('devices:set-enabled')(event, 'remote-one', true);
  assert.equal(terminal.calls.filter(call => call[0] === 'closeDevice').length, 0);
  await handlers.get('devices:set-enabled')(event, 'remote-one', false);
  await handlers.get('devices:remove')(event, 'remote-two');
  assert.deepEqual(terminal.calls.filter(call => call[0] === 'closeDevice'), [
    ['closeDevice', 'remote-one'], ['closeDevice', 'remote-two'],
  ]);
  terminalOptions.sendEvent({ id: 'one', type: 'data', data: 'x' });
  assert.deepEqual(sent.at(-1), ['terminal:event', { id: 'one', type: 'data', data: 'x' }]);
  let prevented = 0;
  appListeners.get('before-quit')({ preventDefault: () => { prevented += 1; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(prevented, 1);
  assert.equal(terminal.destroyed, 1);
  assert.equal(devices.destroyed, 1);
  assert.equal(quitCalls, 1);
});

test('Windows terminal uses the selected PowerShell and filtered user environment', async t => {
  const appKey = `MOUSECREW_${require('node:crypto').randomBytes(8).toString('hex')}`;
  const env = { SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\test',
    [appKey]: 'app', ELECTRON_RANDOM: 'app', npm_random: 'app',
    NODE_OPTIONS: 'app', INIT_CWD: 'app', PI_CODING_AGENT_DIR: 'app', PATH: 'C:\\app\\node_modules\\.bin;C:\\Tools' };
  const readWindowsEnvironment = () => JSON.stringify({
    machine: { Path: 'C:\\Windows\\System32;C:\\app\\node_modules\\.bin', MACHINE_VALUE: 'system' },
    user: { Path: 'C:\\Tools', JAVA_HOME: 'user', [appKey]: 'blocked' },
  });
  const state = fixture(t, { platform: 'win32', env, readWindowsEnvironment,
    windowsShellExists: name => name === 'C:\\Tools\\pwsh.exe' });
  const opened = state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 });
  assert.equal(opened.shell, 'C:\\Tools\\pwsh.exe');
  assert.deepEqual(state.spawns[0].slice(0, 2), ['C:\\Tools\\pwsh.exe', []]);
  assert.equal(state.spawns[0][2].useConptyDll, true);
  const child = state.spawns[0][2].env;
  assert.equal(child.JAVA_HOME, 'user');
  assert.equal(child.MACHINE_VALUE, 'system');
  assert.equal(child.USERPROFILE, 'C:\\Users\\test');
  assert.equal(child.PATH, 'C:\\Windows\\System32;C:\\Tools');
  for (const key of [appKey, 'ELECTRON_RANDOM', 'npm_random', 'NODE_OPTIONS', 'INIT_CWD', 'PI_CODING_AGENT_DIR']) {
    assert.equal(Object.hasOwn(child, key), false);
  }
  await state.service.close(state.event, opened.id);
  assert.deepEqual(state.ptys[0].signals, [undefined]);
  assert.equal(WindowsTerminalShell({ SystemRoot: 'C:\\Windows' }, name => name.endsWith('powershell.exe')),
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(WindowsTerminalShell({}, () => false), null);
  const filtered = WindowsTerminalEnvironment(env, () => { throw new Error('read failed'); });
  for (const key of [appKey, 'ELECTRON_RANDOM', 'npm_random', 'NODE_OPTIONS', 'INIT_CWD', 'PI_CODING_AGENT_DIR']) {
    assert.equal(Object.hasOwn(filtered, key), false);
  }
  assert.equal(filtered.PATH, 'C:\\Tools');
});

for (const trigger of ['close', 'navigation', 'window', 'renderer', 'destroy']) {
  test(`Windows ${trigger} waits for terminal cleanup`, async t => {
    const pty = new FakePty(4103);
    pty.kill = () => { pty.kills += 1; };
    const state = fixture(t, { platform: 'win32', spawnTerminal: () => pty,
      env: { SystemRoot: 'C:\\Windows' },
      readWindowsEnvironment: () => JSON.stringify({ machine: {}, user: {} }),
      windowsShellExists: name => name.endsWith('powershell.exe'),
    });
    const opened = state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 });
    if (trigger === 'close') state.service.close(state.event, opened.id);
    if (trigger === 'navigation') state.window.webContents.emit('did-start-navigation', {}, '', false, true);
    if (trigger === 'window') state.window.emit('closed');
    if (trigger === 'renderer') state.window.webContents.emit('render-process-gone');
    const destroyed = state.service.destroy();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pty.kills, 1);
    assert.equal(state.service.terminals.size, 1);
    pty.emitExit();
    await destroyed;
    assert.equal(pty.kills, 1);
    assert.equal(state.service.terminals.size, 0);
  });
}

test('Windows terminal cleans up a shell that exits itself and a partly initialized terminal', async t => {
  const pty = new FakePty(4100);
  const state = fixture(t, { platform: 'win32', spawnTerminal: () => pty,
    env: { SystemRoot: 'C:\\Windows' }, readWindowsEnvironment: () => JSON.stringify({ machine: {}, user: {} }),
    windowsShellExists: name => name.endsWith('powershell.exe') });
  const opened = state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 });
  pty.emitExit(7, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pty.kills, 0);
  assert.equal(state.service.terminals.has(opened.id), false);
  assert.equal(state.events.at(-1).exitCode, 7);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failed = new FakePty(4101);
  failed.onExit = () => { throw new Error('broken listener'); };
  state.service.spawnTerminal = () => failed;
  assert.throws(() => state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 }), error => code(error, 'spawn_failed'));
  t.mock.timers.tick(30000);
  assert.equal(failed.kills, 1);
  assert.equal(state.service.terminals.size, 0);
});

test('Windows terminal bounds a close without an exit event', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warn = t.mock.method(console, 'warn', () => {});
  const pty = new FakePty(4104);
  pty.kill = () => { pty.kills += 1; };
  const state = fixture(t, { platform: 'win32', spawnTerminal: () => pty,
    env: { SystemRoot: 'C:\\Windows' }, readWindowsEnvironment: () => JSON.stringify({ machine: {}, user: {} }),
    windowsShellExists: name => name.endsWith('powershell.exe') });
  const opened = state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 });
  const closing = state.service.close(state.event, opened.id);
  t.mock.timers.tick(29999);
  assert.equal(state.service.terminals.size, 1);
  t.mock.timers.tick(1);
  await closing;
  assert.equal(state.service.terminals.size, 0);
  assert.match(warn.mock.calls[0].arguments[0], /终端关闭超时/);
  pty.emitExit();
  assert.equal(pty.kills, 1);
});

for (const trigger of ['exit-first', 'close-first', 'destroy']) {
  test(`Windows terminal kills its pty once on ${trigger}`, async t => {
    const pty = new FakePty(4102);
    const state = fixture(t, { platform: 'win32', spawnTerminal: () => pty,
      env: { SystemRoot: 'C:\\Windows' }, readWindowsEnvironment: () => JSON.stringify({ machine: {}, user: {} }),
      windowsShellExists: name => name.endsWith('powershell.exe') });
    const opened = state.service.open(state.event, { scope: 'device', cols: 80, rows: 24 });
    if (trigger === 'exit-first') pty.emitExit();
    const closing = trigger === 'destroy' ? state.service.destroy() : state.service.close(state.event, opened.id);
    if (trigger === 'close-first') pty.emitExit();
    await closing;
    await state.service.destroy();
    assert.equal(pty.kills, trigger === 'exit-first' ? 0 : 1);
  });
}
