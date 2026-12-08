const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AppLoginItem = require('../desktop/main/AppLoginItem');
const BackendStartupService = require('../desktop/main/BackendStartupService');
const startupPaths = require('../kit/core/startup/startupPaths');
const readAppLoginItem = require('../kit/core/startup/readAppLoginItem');

function fixture(t, platform = 'darwin') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'app-login-item-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const writes = [];
  const app = {
    isPackaged: true, state: { openAtLogin: false, executableWillLaunchAtLogin: false, status: 'not-registered' },
    getLoginItemSettings() { return { ...this.state }; },
    setLoginItemSettings(value) {
      writes.push(value);
      this.state = { openAtLogin: value.openAtLogin, executableWillLaunchAtLogin: value.openAtLogin, status: value.openAtLogin ? 'enabled' : 'not-registered' };
    },
  };
  const service = { present: false, async installed() { return this.present; } };
  const login = new AppLoginItem({ app, platform, home, service });
  return { home, app, service, login, writes, marker: startupPaths.loginItemFile(home) };
}

for (const platform of ['darwin', 'win32']) {
  test(`${platform}: system is authoritative; launch snapshot and post-write readback agree`, async t => {
    const f = fixture(t, platform);
    f.login.sync();
    assert.equal(readAppLoginItem(f.home), false);
    f.app.state = { openAtLogin: true, executableWillLaunchAtLogin: true, status: 'enabled' };
    assert.equal((await f.login.read()).enabled, true);
    assert.equal(readAppLoginItem(f.home), false, 'reading a page does not substitute the saved copy for the system');
    f.login.sync(); assert.equal(readAppLoginItem(f.home), true);
    assert.equal((await f.login.set(false)).enabled, false);
    assert.equal(readAppLoginItem(f.home), false);
    assert.equal((await f.login.set(true)).enabled, true);
    assert.equal(readAppLoginItem(f.home), true);
    assert.deepEqual(f.writes, [{ openAtLogin: false }, { openAtLogin: true }]);
  });
  test(`${platform}: failed write reads system back, keeps switch off and hides native errors`, async t => {
    const f = fixture(t, platform);
    f.app.setLoginItemSettings = () => { throw Error('native-private-details'); };
    const state = await f.login.set(true);
    assert.equal(state.enabled, false);
    assert.match(state.message, /没改成/);
    assert.doesNotMatch(state.message, /native-private-details/);
  });
  test(`${platform}: backend service blocks reading and a newly installed service blocks the actual enable`, async t => {
    const f = fixture(t, platform);
    assert.equal((await f.login.read()).disabled, false);
    f.service.present = true;
    assert.equal((await f.login.read()).disabled, true);
    const state = await f.login.set(true);
    assert.equal(state.enabled, false);
    assert.match(state.message, /mousecrew-server service uninstall/);
    assert.deepEqual(f.writes, []);
  });
}

test('Windows reads executableWillLaunchAtLogin, including a system-disabled startup entry', async t => {
  const f = fixture(t, 'win32');
  f.app.state = { openAtLogin: true, executableWillLaunchAtLogin: false };
  assert.equal((await f.login.read()).enabled, false);
  f.login.sync(); assert.equal(readAppLoginItem(f.home), false);
});

test('source run never calls the native login-item API or writes a snapshot', async t => {
  const f = fixture(t); f.app.isPackaged = false;
  f.app.getLoginItemSettings = f.app.setLoginItemSettings = () => assert.fail('source run must not register Electron');
  assert.equal(f.login.sync().supported, false);
  assert.match((await f.login.set(true)).message, /从源码运行/);
  assert.equal(fs.existsSync(f.marker), false);
});

test('macOS approval state explains the system settings path', async t => {
  const f = fixture(t); f.app.state = { openAtLogin: true, status: 'requires-approval' };
  const state = await f.login.read();
  assert.equal(state.approval, true);
  assert.match(state.message, /系统设置 → 通用 → 登录项/);
});

test('macOS service reads only the shared own definition, not another agent', async t => {
  const f = fixture(t);
  const service = new BackendStartupService({ home: f.home, env: {}, platform: 'darwin' });
  const own = startupPaths.macPlist(f.home);
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, '<plist/>');
  assert.equal(await service.installed(), true);
  fs.renameSync(own, path.join(path.dirname(own), 'another.plist'));
  assert.equal(await service.installed(), false);
});

test('Windows task read uses the shared identity and bounded command helper, with no private env', async t => {
  const f = fixture(t, 'win32'); const calls = [];
  const definition = startupPaths.windowsDefinition(f.home, {});
  fs.mkdirSync(path.dirname(definition), { recursive: true }); fs.writeFileSync(definition, '<Task/>');
  const service = new BackendStartupService({ home: f.home, platform: 'win32', env: { SystemRoot: 'C:\\Windows', PRIVATE: 'must-not-leak' },
    run: async (...args) => { calls.push(args); return { stdout: '{"exists":true}', stderr: '' }; } });
  assert.equal(await service.installed(), true);
  const [executable, args, options] = calls[0];
  assert.equal(executable, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(options.env.MOUSECREW_SVC_TASK, startupPaths.SCHEDULED_TASK);
  assert.equal(options.env.PRIVATE, undefined);
  assert.ok(options.timeout > 0);
  const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
  assert.match(script, /Get-ScheduledTask/); assert.doesNotMatch(script, /Register-ScheduledTask|schtasks|Set-/);
  fs.unlinkSync(definition);
  assert.equal(await service.installed(), false, 'a same-named task without our own definition is not an installation');
  assert.equal(calls.length, 1);
});
