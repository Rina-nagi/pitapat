const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SystemService } = require('../src/lib/system-service');
const linux = require('../src/lib/system-service-linux');
const { UNIT_NAME } = require('../src/lib/system-service-common');
const mac = require('../src/lib/system-service-mac');
const windowsTask = require('../src/lib/system-service-windows-task');
const { setup } = require('./server-link-fixture.cjs');

function manager(t, platform) {
  const rig = setup(t);
  const calls = [];
  const state = { installed: false, pid: 4321, failure: null };
  let ctx;
  const run = async (command, args, options) => {
    calls.push([command, ...args]);
    const text = args.join(' ');
    if (state.failure && text.includes(state.failure)) return { status: 1, stderr: 'manager refused restart' };
    if (command === 'systemctl') return { status: 0, stdout: `MainPID=${state.pid}\n` };
    if (command === 'launchctl') return { status: 0, stdout: `label = {\n  state = running\n  pid = ${state.pid}\n}` };
    if (command.toLowerCase().includes('powershell')) {
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      let value;
      if (script.includes("Name = 'wscript.exe'")) value = { ok: true, pids: [] };
      else if (script.includes('Win32_Process')) {
        assert.equal(options.env.MOUSECREW_SVC_NODE, '/original/node');
        assert.equal(options.env.MOUSECREW_SVC_BIN, '/original/bin');
        assert.equal(options.env.MOUSECREW_SVC_DATA, rig.dataDir);
        value = { ok: true, pid: state.pid };
      } else value = { ok: true, exists: state.installed, state: 'Running',
        command: path.join(rig.root, 'wscript.exe'), arguments: `//nologo "${windowsTask.launcherPath(ctx)}"` };
      return { status: 0, stdout: JSON.stringify(value) };
    }
    if (command.toLowerCase().includes('taskkill')) state.pid = null;
    return { status: 0, stdout: '', stderr: '' };
  };
  const service = new SystemService({ platform, home: rig.root, uid: 501, user: 'tester',
    env: { PATH: '/ssh/new/path', LOCALAPPDATA: rig.root }, nodePath: '/ssh/node', binPath: '/ssh/bin', run });
  ctx = service._context();
  const file = platform === 'linux' ? path.join(linux.unitDirectory(ctx.env, ctx.home), UNIT_NAME)
    : platform === 'darwin' ? mac.plistPath(ctx) : windowsTask.recordPath(ctx);
  function installRecord() {
    state.installed = true;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, platform === 'win32'
      ? JSON.stringify({ dataDir: rig.dataDir, nodePath: '/original/node', binPath: '/original/bin', pathEnv: '/old/path' })
      : 'original install-time definition with original PATH');
  }
  return { ...rig, service, calls, state, file, installRecord };
}

for (const platform of ['linux', 'darwin', 'win32']) {
  test(`${platform} restart without installation never starts or installs anything`, async t => {
    const rig = manager(t, platform);
    assert.equal(await rig.service.runningPid(), null);
    const response = await rig.service.restart();
    assert.equal(response.ok, false);
    assert.match(response.lines[0], /没装过/);
    assert.equal(rig.calls.length, 0);
  });
  test(`${platform} restart uses existing service and preserves its definition and PATH`, async t => {
    const rig = manager(t, platform);
    rig.installRecord();
    const original = fs.readFileSync(rig.file, 'utf8');
    assert.equal(await rig.service.runningPid(), 4321);
    rig.calls.length = 0;
    assert.equal((await rig.service.restart()).ok, true);
    assert.equal(fs.readFileSync(rig.file, 'utf8'), original);
    const calls = rig.calls.map(call => call.join(' '));
    assert.ok(!calls.some(line => /daemon-reload|enable|\/Create|bootstrap|bootout/.test(line)), calls.join('\n'));
    if (platform === 'linux') {
      assert.deepEqual(calls, ['systemctl --user reset-failed mousecrew-server.service', 'systemctl --user restart mousecrew-server.service']);
    } else if (platform === 'darwin') {
      assert.ok(calls.includes('launchctl kickstart -k gui/501/com.mousecrew.server'));
    } else {
      assert.ok(calls.some(line => line.includes('/End /TN mousecrew-server')));
      assert.ok(calls.some(line => line.includes('/Run /TN mousecrew-server')));
      assert.ok(calls.some(line => line.includes('/PID 4321 /F')));
    }
  });
  test(`${platform} failed restart reports manager words without rewriting the definition`, async t => {
    const rig = manager(t, platform);
    rig.installRecord();
    const original = fs.readFileSync(rig.file, 'utf8');
    rig.state.failure = platform === 'linux' ? 'restart' : platform === 'darwin' ? 'kickstart' : '/Run';
    const response = await rig.service.restart();
    assert.equal(response.ok, false);
    assert.match(response.lines.join(' '), /manager refused restart/);
    assert.equal(fs.readFileSync(rig.file, 'utf8'), original);
  });
}
