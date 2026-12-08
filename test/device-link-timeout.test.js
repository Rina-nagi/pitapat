const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const DeviceLink = require('../src/lib/device-link');
const codec = require('../src/lib/device-link-code');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');

test('a stalled exchange is timed out and leaves the local directory untouched', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'device-link-timeout-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined;
  const link = new DeviceLink({ directory, privateFiles, deviceKeys: { list: () => [] }, pairing: { isCurrent: () => false },
    fetch: (_url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }) });
  const keepAlive = setTimeout(() => {}, 12000);
  try {
    await assert.rejects(link.join(codec.encode('http://localhost:1234', 'c'.repeat(24), '主设备'), 'member'), { code: 'unreachable' });
  } finally { clearTimeout(keepAlive); }
  assert.deepEqual(fs.readdirSync(directory), []);
});
