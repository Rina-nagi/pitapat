const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const openMicrophoneSettings = require('../desktop/main/openMicrophoneSettings');

const UNAVAILABLE = 'microphone_settings_unavailable';

function system({ openExternal = async () => {}, spawnEvent = 'spawn', spawnThrows = false } = {}) {
  const opened = [], spawned = [];
  const shell = { openExternal: async url => { opened.push(url); return openExternal(url); } };
  const spawn = (command, args, options) => {
    spawned.push({ command, args, options });
    if (spawnThrows) throw new Error('spawn failed');
    const child = Object.assign(new EventEmitter(), { unref() { spawned.at(-1).unref = true; } });
    setImmediate(() => child.emit(spawnEvent, new Error('missing')));
    return child;
  };
  return { shell, spawn, opened, spawned };
}

test('each system opens its own microphone settings page', async () => {
  const mac = system();
  assert.deepEqual(await openMicrophoneSettings({ platform: 'darwin', ...mac }), { ok: true });
  assert.deepEqual(mac.opened, ['x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone']);

  const windows = system();
  assert.deepEqual(await openMicrophoneSettings({ platform: 'win32', ...windows }), { ok: true });
  assert.deepEqual(windows.opened, ['ms-settings:privacy-microphone']);

  const linux = system();
  assert.deepEqual(await openMicrophoneSettings({ platform: 'linux', ...linux }), { ok: true });
  assert.deepEqual(linux.opened, []);
  assert.deepEqual(linux.spawned, [{ command: 'gnome-control-center', args: ['sound'], options: { detached: true, stdio: 'ignore' }, unref: true }]);
});

test('an unknown system or a failed launch reports unavailable instead of pretending it opened', async () => {
  const cases = [
    ['freebsd', system()],
    ['win32', system({ openExternal: async () => { throw new Error('no handler'); } })],
    ['linux', system({ spawnEvent: 'error' })],
    ['linux', system({ spawnThrows: true })],
  ];
  for (const [platform, fakes] of cases) {
    const result = await openMicrophoneSettings({ platform, ...fakes });
    assert.equal(result.ok, false, platform);
    assert.equal(result.error.code, UNAVAILABLE, platform);
  }
});
