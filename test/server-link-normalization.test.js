const test = require('node:test');
const assert = require('node:assert/strict');
const DeviceLink = require('../src/lib/device-link');
const routes = require('../src/routes/device-link');

test('offline and HTTP keep tailnet and unknown refusals identical through the exported normalizer', async t => {
  const normalized = [];
  const normalize = routes.deviceLinkErrorCode;
  t.mock.method(routes, 'deviceLinkErrorCode', error => { normalized.push(error.code); return normalize(error); });
  const { setup, backend, invoke } = require('./server-link-fixture.cjs');
  const errors = ['tailnet_not_installed', 'tailnet_not_running', 'tailnet_not_found', 'tailnet_offline', 'tailnet_error',
    'unrecognized_failure', 'already_configured', 'main_device', 'busy', 'files_changed'];
  for (const code of errors) {
    await t.test(code, async t => {
      const rig = setup(t);
      t.mock.method(DeviceLink.prototype, 'join', async () => { throw Object.assign(new Error('private exception /private/path'), { code }); });
      const offline = await invoke(rig, 'join');
      const online = await backend(t, rig, { status: routes.STATUS[normalize({ code })] || 503, value: { error: normalize({ code }) } });
      const http = await invoke(rig, 'join');
      assert.equal(http.exitCode, offline.exitCode);
      assert.deepEqual(http.lines, offline.lines);
      assert.equal(online.calls.length, 1);
      assert.equal(offline.code, normalize({ code }));
      assert.equal(offline.status, routes.STATUS[offline.code] || 503);
      assert.ok(!offline.lines.join('\n').includes('/private/path'));
      assert.ok(normalized.includes(code), 'CLI must consume the owner normalizer rather than reimplement it');
    });
  }
});
