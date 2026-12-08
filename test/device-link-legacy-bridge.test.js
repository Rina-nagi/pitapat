const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const DeviceLink = require('../src/lib/device-link');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');

test('legacy home bridge without a device link record does not give the backend a linked address', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-device-link-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'home-bridge.json');
  const legacy = JSON.stringify({ enabled: true, address: 'https://legacy.example' });
  fs.writeFileSync(file, legacy, { mode: 0o600 });
  const link = new DeviceLink({ directory: root,
    privateFiles: process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : undefined });
  assert.equal(fs.existsSync(path.join(root, 'device-link.json')), false);
  const status = link.status();
  assert.equal(status.address, null);
  assert.equal(status.linked, false);
  assert.deepEqual(fs.readdirSync(root), ['home-bridge.json']);
  assert.equal(fs.readFileSync(file, 'utf8'), legacy);
});
