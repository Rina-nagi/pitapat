const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { load } = require('../src/config');
const DeviceKeyStore = require('../src/lib/device-keys');
const DeviceLink = require('../src/lib/device-link');
const { setup, invoke } = require('./server-link-fixture.cjs');

for (const relative of [false, true]) {
  test(`offline CLI and backend use the same configured key store: ${relative ? 'relative' : 'absolute'} tokenFile`, async t => {
    const rig = setup(t, { dbPath: '../storage/mousecrew.db' });
    const tokenFile = relative ? './auth.json' : rig.tokenFile;
    fs.writeFileSync(path.join(rig.dataDir, 'config.json'), JSON.stringify({
      dbPath: '../storage/mousecrew.db', tokenFile,
    }));
    fs.writeFileSync(path.join(rig.dataDir, 'agents.json'), JSON.stringify({ agents: [],
      workspaces: [{ id: 'member', displayName: 'Member', workDir: rig.root }],
    }));
    assert.notEqual(process.cwd(), rig.dataDir);
    const { config } = load({ root: rig.dataDir });
    let assembled;
    const status = DeviceLink.prototype.status;
    t.mock.method(DeviceLink.prototype, 'status', function () {
      assembled = { keyFile: this.deviceKeys.file, directory: this.directory };
      return status.call(this);
    });
    assert.equal((await invoke(rig, 'status')).code, 'unlinked');
    assert.deepEqual(assembled, {
      keyFile: DeviceKeyStore.deviceKeysFile(config.tokenFile), directory: path.dirname(config.dbPath),
    }, 'offline CLI must preserve the backend key store and database path bases');
  });
}
