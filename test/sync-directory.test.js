const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const syncDirectory = require('../kit/core/private-file/syncDirectory');

for (const platform of ['win32', 'darwin', 'linux']) {
  test(`directory flush on ${platform} preserves the platform syscall contract`, t => {
    const calls = [];
    t.mock.method(fs, 'openSync', (...args) => { calls.push(['open', ...args]); return 42; });
    t.mock.method(fs, 'fsyncSync', descriptor => calls.push(['fsync', descriptor]));
    t.mock.method(fs, 'closeSync', descriptor => calls.push(['close', descriptor]));
    syncDirectory('directory', platform);
    assert.deepEqual(calls, platform === 'win32' ? [] : [
      ['open', 'directory', 'r'], ['fsync', 42], ['close', 42],
    ]);
  });
}
