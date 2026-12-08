const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const KimiCuInstaller = require('../desktop/main/KimiCuInstaller');

test('KimiCU installation opens the official script in visible Terminal', async () => {
  let invocation;
  const child = new EventEmitter();
  const installer = new KimiCuInstaller((command, args, options) => {
    invocation = { command, args, options };
    return child;
  }, { platform: 'darwin', env: {} });
  const pending = installer.install();
  child.emit('close', 0);
  assert.deepEqual(await pending, { opened: true });
  assert.deepEqual(invocation, {
    command: '/usr/bin/osascript',
    args: [
      '-e',
      'tell application "Terminal" to do script "curl -fsSL https://cdn.kimi.com/kimi-computer-use/latest/setup_macos.sh | bash"',
    ],
    options: { stdio: 'ignore' },
  });
});

test('KimiCU installation opens the official script in a visible PowerShell window on Windows', async () => {
  let invocation;
  const child = new EventEmitter();
  const installer = new KimiCuInstaller((command, args, options) => {
    invocation = { command, args, options };
    return child;
  }, { platform: 'win32', env: { SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe' } });
  const pending = installer.install();
  child.emit('close', 0);
  assert.deepEqual(await pending, { opened: true });
  assert.deepEqual(invocation, {
    command: 'C:\\Windows\\System32\\cmd.exe',
    args: [
      '/d',
      '/s',
      '/c',
      'start "" "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "Invoke-RestMethod \'https://cdn.kimi.com/kimi-computer-use-windows/latest/setup_windows.ps1\' | Invoke-Expression"',
    ],
    options: { stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true },
  });
});

test('KimiCU installation reports a PowerShell window that did not open on Windows', async () => {
  for (const fail of [child => child.emit('close', 1), child => child.emit('error', new Error('ENOENT'))]) {
    const child = new EventEmitter();
    const installer = new KimiCuInstaller(() => child, { platform: 'win32', env: {} });
    const pending = installer.install();
    fail(child);
    await assert.rejects(pending, { message: '未能打开 PowerShell 窗口，请重试。' });
  }
});

test('preload exposes only an IPC call for KimiCU installation', async () => {
  const originalLoad = Module._load;
  const calls = [];
  let api;
  Module._load = function load(request, parent, isMain) {
    if (request === 'electron') {
      return {
        contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
        ipcRenderer: {
          invoke: (...args) => { calls.push(args); return Promise.resolve({ opened: true }); },
          on() {},
          removeListener() {},
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  const preload = require.resolve('../desktop/preload/index.js');
  delete require.cache[preload];
  try {
    require(preload);
    assert.deepEqual(await api.installKimiCu(), { opened: true });
    assert.deepEqual(calls, [['kimi-cu:install']]);
  } finally {
    delete require.cache[preload];
    Module._load = originalLoad;
  }
});
