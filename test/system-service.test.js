// system-service.test.js — install / status / uninstall as a per-user systemd
// service. No real systemctl is ever called: the runner is a recording spy.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { SystemService, UNIT_NAME } = require('../src/lib/system-service');
const { commandRunner } = require('../src/lib/system-service-common');

// systemd user units only exist on Linux: system-service-linux.js installs them only when
// platform === 'linux'. Injecting 'linux' on another host would build a unit out of host path
// semantics (path.delimiter, drive letters), so those cases are skipped elsewhere.
const LINUX_ONLY = process.platform === 'linux'
  ? false
  : `systemd units are installed only on linux (system-service-linux.js); host is ${process.platform}`;

function makeService(t, { env = {}, run, platform = 'linux' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-service-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const calls = [];
  const fakeRun = run || ((command, args) => {
    calls.push([command, ...args].join(' '));
    if (command === 'loginctl') return { status: 0, stdout: 'Linger=no\n', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  });
  const service = new SystemService({
    platform,
    env: { PATH: `/fake/bin${path.delimiter}/usr/bin`, HOME: home, ...env },
    home,
    user: 'tester',
    nodePath: '/usr/bin/node',
    binPath: '/opt/mousecrew/bin/mousecrew-server.js',
    run: fakeRun,
  });
  const dataDir = path.join(root, 'data');
  const unitFile = path.join(home, '.config', 'systemd', 'user', UNIT_NAME);
  return { service, root, home, dataDir, unitFile, calls };
}

test('install writes an absolute-path unit, keeps the caller’s PATH and no other env, then enables and starts', { skip: LINUX_ONLY }, async (t) => {
  const { service, dataDir, unitFile, calls } = makeService(t, {
    env: { FAKE_SECRET: 'xyz-secret-marker' },
  });
  const result = await service.install({ dataDir });
  assert.equal(result.ok, true, result.lines.join('\n'));

  const unit = fs.readFileSync(unitFile, 'utf8');
  assert.match(unit, /^ExecStart="\/usr\/bin\/node" "\/opt\/mousecrew\/bin\/mousecrew-server\.js" run --data-dir "/m,
    'the start line is the absolute node + this script + the resolved data directory, each quoted');
  assert.ok(unit.includes(`--data-dir "${dataDir}"`), 'the resolved absolute data directory lands in the unit');
  assert.match(unit, /^Environment=PATH="\/fake\/bin:\/usr\/bin"$/m, 'the install-time PATH is captured');
  assert.ok(!unit.includes('xyz-secret-marker'), 'no other environment variable leaks into the unit');
  assert.match(unit, /^Restart=on-failure$/m, 'a crash restarts the backend');
  assert.match(unit, /^RestartSec=3$/m, '…within seconds');
  assert.match(unit, /^StartLimitIntervalSec=/m);
  assert.match(unit, /^StartLimitBurst=/m, 'a server that never stays up stops retrying instead of flooding');

  assert.deepEqual(calls, [
    'systemctl --user daemon-reload',
    'systemctl --user enable mousecrew-server.service',
    'systemctl --user reset-failed mousecrew-server.service',
    'systemctl --user start mousecrew-server.service',
    'loginctl show-user tester --property=Linger',
  ]);
  assert.ok(!calls.some((call) => call.startsWith('sudo')), 'sudo is never run for her');
  assert.ok(result.lines.some((line) => line.includes('sudo loginctl enable-linger tester')),
    'Linger=no says the human sentence with her username');
});

test('install with linger already on does not print the linger warning', { skip: LINUX_ONLY }, async (t) => {
  const { service, dataDir } = makeService(t, {
    run: (command) => ({ status: 0, stdout: command === 'loginctl' ? 'Linger=yes\n' : '', stderr: '' }),
  });
  const result = await service.install({ dataDir });
  assert.equal(result.ok, true);
  assert.ok(!result.lines.some((line) => line.includes('enable-linger')));
});

test('unit paths are encoded per consumer: the exe path keeps $ literal, argv doubles it, % doubles for both', { skip: LINUX_ONLY }, async (t) => {
  const { service, dataDir, unitFile } = makeService(t);
  service.nodePath = '/opt/node build$literal/node';            // exe path: space + dollar
  service.binPath = '/opt/crew %h/bin/se"rver\\.js';            // argv: specifier, quote, backslash
  const spaced = path.join(dataDir, 'my data-${UNSET_MARKER}'); // argv: space + dollar-brace
  const result = await service.install({ dataDir: spaced });
  assert.equal(result.ok, true, result.lines.join('\n'));
  const unit = fs.readFileSync(unitFile, 'utf8');
  const exec = unit.split('\n').find((line) => line.startsWith('ExecStart='));
  // The first word is looked up with specifier expansion only — no argv-style
  // dollar unescaping — so its $ stays single (and systemd will find it).
  assert.ok(exec.startsWith('ExecStart="/opt/node build$literal/node" '),
    'the exe path keeps a literal single $');
  assert.ok(exec.includes('"/opt/crew %%h/bin/se\\"rver\\\\.js"'),
    'argv item: % doubled, quote and backslash escaped');
  assert.ok(exec.includes('my data-$${UNSET_MARKER}'), 'a literal ${…} in an argument is written $$');
  const argv = exec.slice(exec.indexOf(' run --data-dir'));
  assert.ok(!/(?<!\$)\$(?!\$)/.test(argv.replace(/\$\$/g, '')), 'no bare $ survives in argv');
  assert.ok(!/(?<!%)%(?!%)/.test(exec.replace(/%%/g, '')), 'no bare specifier survives');
  // …and reading our own file back returns the literal directory.
  assert.equal(service._installedDataDir(), spaced, 'the data directory round-trips literally');
});

test('PATH in Environment= keeps a literal single $ (its rules are not ExecStart’s)', { skip: LINUX_ONLY }, async (t) => {
  const { service, dataDir, unitFile } = makeService(t, {
    env: { PATH: '/a$HOME/b:/usr/bin' },
  });
  const result = await service.install({ dataDir });
  assert.equal(result.ok, true, result.lines.join('\n'));
  const unit = fs.readFileSync(unitFile, 'utf8');
  assert.ok(unit.includes('Environment=PATH="/a$HOME/b:/usr/bin"'),
    'Environment= values undergo specifier expansion but not variable expansion — doubling $ would corrupt PATH');
});

test('a path with a newline is refused before anything is written', { skip: LINUX_ONLY }, async (t) => {
  const { service, unitFile } = makeService(t);
  const result = await service.install({ dataDir: '/tmp/evil\nExecStartPost=/bin/sh' });
  assert.equal(result.ok, false);
  assert.ok(result.lines[0].includes('换行'));
  assert.equal(fs.existsSync(unitFile), false, 'nothing was written');
});

test('a second install rewrites the unit with the new paths and restarts the service', { skip: LINUX_ONLY }, async (t) => {
  const { service, dataDir, unitFile, calls } = makeService(t);
  await service.install({ dataDir });
  const first = fs.readFileSync(unitFile, 'utf8');

  service.nodePath = '/usr/local/bin/node';
  calls.length = 0;
  const again = await service.install({ dataDir });
  const second = fs.readFileSync(unitFile, 'utf8');
  assert.notEqual(second, first, 'the unit is rewritten with this call’s paths');
  assert.ok(second.includes('"/usr/local/bin/node"'), 'the new node landed');
  assert.ok(calls.includes('systemctl --user restart mousecrew-server.service'), 'a reinstall restarts');
  assert.ok(again.lines.some((line) => line.includes('重写')));
  // The systemctl sequence is the one this file inherited, start to finish: a
  // reinstall with nothing alive in the data directory does not turn to
  // systemd for a MainPID first.
  assert.deepEqual(calls, [
    'systemctl --user daemon-reload',
    'systemctl --user enable mousecrew-server.service',
    'systemctl --user reset-failed mousecrew-server.service',
    'systemctl --user restart mousecrew-server.service',
    'loginctl show-user tester --property=Linger',
  ]);
});

test('install refuses when a hand-run server owns the data directory, naming the PID', { skip: LINUX_ONLY }, async (t) => {
  const { service, dataDir, unitFile } = makeService(t);
  fs.mkdirSync(dataDir, { recursive: true });
  // assertNoActiveServer checks the recorded PID is alive and answers a fetch.
  const live = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: 'test' }));
  });
  await new Promise((resolve) => live.listen(0, '127.0.0.1', resolve));
  t.after(() => { live.closeAllConnections(); live.close(); });
  const { port } = live.address();
  fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify({
    pid: process.pid, address: '127.0.0.1', port, version: 'test',
  }));

  const result = await service.install({ dataDir });
  assert.equal(result.ok, false);
  assert.ok(result.lines[0].includes(String(process.pid)), 'the refusal names the running PID');
  assert.equal(fs.existsSync(unitFile), false, 'nothing was written');
});

test('status says it plainly: running with PID and port, crashed-restart count, linger', { skip: LINUX_ONLY }, async (t) => {
  const shown = [
    'ActiveState=active', 'SubState=running', 'MainPID=4242',
    'NRestarts=2', 'Result=success', 'ActiveEnterTimestamp=Tue 2026-10-14 16:00:00 CST',
  ].join('\n');
  const { service, dataDir } = makeService(t, {
    run: (command, args) => {
      if (command === 'loginctl') return { status: 0, stdout: 'Linger=yes\n', stderr: '' };
      if (args.includes('show')) return { status: 0, stdout: shown, stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  const result = await service.install({ dataDir });
  assert.equal(result.ok, true);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify({ pid: 4242, address: '127.0.0.1', port: 18777, version: 'test' }));

  const status = (await service.status());
  const text = status.lines.join('\n');
  assert.ok(text.includes('在跑') && text.includes('4242'), 'running says the PID');
  assert.ok(text.includes('18777'), 'the port comes from the data directory record');
  assert.ok(text.includes('拉起来过 2 次'), 'crash-restarts are told');
});

test('status on the real failed captures says systemd stopped, where the reason lives, and the rescue', { skip: LINUX_ONLY }, async (t) => {
  // Rows from the architect's 2026-10-14 real-systemd table (Ubuntu 24.04,
  // systemd 255.4), fed back key for key. On that box both the crash loop and
  // the broken config ended ActiveState=failed — Result was 'signal' or
  // 'exit-code', never 'start-limit-hit'. That Result is fed too (other
  // versions may emit it) and must read the same.
  const rows = [
    { name: 'killed three times', result: 'signal', restarts: 3 },
    { name: 'broken config, retries exhausted', result: 'exit-code', restarts: 2 },
    { name: 'broken config, manual starts still refused', result: 'exit-code', restarts: 2 },
    { name: 'start-limit Result (never seen on 255.4, kept covered)', result: 'start-limit-hit', restarts: 3 },
  ];
  for (const row of rows) {
    const shown = [
      'ActiveState=failed', 'SubState=failed', 'MainPID=0',
      `NRestarts=${row.restarts}`, `Result=${row.result}`,
    ].join('\n');
    const { service, dataDir } = makeService(t, {
      run: (command, args) => {
        if (command === 'loginctl') return { status: 0, stdout: 'Linger=yes\n', stderr: '' };
        if (args.includes('show')) return { status: 0, stdout: shown, stderr: '' };
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    await service.install({ dataDir });
    const status = (await service.status());
    const text = status.lines.join('\n');
    assert.ok(text.includes('不再自己重起'), `${row.name}: the stop is said (${row.result})`);
    assert.ok(text.includes('journalctl --user -u mousecrew-server'), `${row.name}: where the reason lives`);
    assert.ok(text.includes('mousecrew-server service install'), `${row.name}: the rescue is named`);
    assert.ok(text.includes(`安排过 ${row.restarts} 次`), `${row.name}: the count is what systemd scheduled`);
    assert.ok(!text.includes(`拉起来过 ${row.restarts} 次`), `${row.name}: never overstated as pick-ups`);
    assert.ok(!text.includes('（failed）'), `${row.name}: the manager’s word is not handed to her`);
  }
});

test('status on the real auto-restart captures says a pick-up is pending, never the manager’s word', { skip: LINUX_ONLY }, async (t) => {
  // Same table, the activating rows. The architect recorded no Result for the
  // first; those lines are simply omitted.
  const rows = [
    { name: 'killed once, 1.5s later', restarts: 0, extra: [] },
    { name: 'broken config, restart +2.5s', restarts: 0, extra: ['Result=exit-code'] },
    { name: 'broken config, +2.5s more', restarts: 1, extra: ['Result=exit-code'] },
  ];
  for (const row of rows) {
    const shown = [
      'ActiveState=activating', 'SubState=auto-restart', 'MainPID=0',
      `NRestarts=${row.restarts}`, ...row.extra,
    ].join('\n');
    const { service, dataDir } = makeService(t, {
      run: (command, args) => {
        if (command === 'loginctl') return { status: 0, stdout: 'Linger=yes\n', stderr: '' };
        if (args.includes('show')) return { status: 0, stdout: shown, stderr: '' };
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    await service.install({ dataDir });
    const text = (await service.status()).lines.join('\n');
    assert.ok(text.includes('刚退了，几秒后自己会再起来'), `${row.name}: the pending pick-up in her words`);
    assert.ok(!text.includes('auto-restart'), `${row.name}: the manager’s word never leaks`);
    assert.ok(!text.includes('停手'), `${row.name}: a pending pick-up is not the give-up`);
    if (row.restarts > 0) {
      assert.ok(text.includes(`拉起来过 ${row.restarts} 次`), `${row.name}: finished pick-ups count as before`);
    }
  }
});

test('status on the real running captures names the PID and the true pick-up count', { skip: LINUX_ONLY }, async (t) => {
  const rows = [
    { name: 'installed and running', pid: 712621, restarts: 0, extra: ['Result=success'] },
    { name: '3s after the first kill', pid: 712782, restarts: 1, extra: [] },
  ];
  for (const row of rows) {
    const shown = [
      'ActiveState=active', 'SubState=running', `MainPID=${row.pid}`,
      `NRestarts=${row.restarts}`, ...row.extra,
      'ActiveEnterTimestamp=Tue 2026-10-14 16:00:00 CST',
    ].join('\n');
    const { service, dataDir } = makeService(t, {
      run: (command, args) => {
        if (command === 'loginctl') return { status: 0, stdout: 'Linger=yes\n', stderr: '' };
        if (args.includes('show')) return { status: 0, stdout: shown, stderr: '' };
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    await service.install({ dataDir });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify({ pid: row.pid, address: '127.0.0.1', port: 18777, version: 'test' }));
    const text = (await service.status()).lines.join('\n');
    assert.ok(text.includes('在跑') && text.includes(String(row.pid)), `${row.name}: running with its PID`);
    assert.ok(text.includes('18777'), `${row.name}: the port from the record`);
    if (row.restarts === 0) {
      assert.ok(text.includes('计数是 0'), row.name);
    } else {
      assert.ok(text.includes(`拉起来过 ${row.restarts} 次`), `${row.name}: while running, the count is true pick-ups`);
    }
    assert.ok(!text.includes('停手'), row.name);
  }
});

test('status after a manual stop just says not running; never installed says so', { skip: LINUX_ONLY }, async (t) => {
  // The architect never ran `systemctl --user stop` on the real box — the
  // guessed shape below (inactive / dead / success) is what feeds this test,
  // flagged as not observed in the field. It must read as plain not-running:
  // no give-up words for a stop she asked for.
  const shown = ['ActiveState=inactive', 'SubState=dead', 'MainPID=0', 'NRestarts=0', 'Result=success'].join('\n');
  const { service, dataDir } = makeService(t, {
    run: (command, args) => {
      if (command === 'loginctl') return { status: 0, stdout: 'Linger=yes\n', stderr: '' };
      if (args.includes('show')) return { status: 0, stdout: shown, stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  await service.install({ dataDir });
  const text = (await service.status()).lines.join('\n');
  assert.ok(text.includes('没在跑'), 'a manual stop reads as simply not running');
  assert.ok(!text.includes('停手') && !text.includes('journalctl'), 'no give-up wording for a stop she asked for');

  const bare = makeService(t);
  const missing = (await bare.service.status());
  assert.equal(missing.ok, true);
  assert.ok(missing.lines[0].includes('没装过'));
});

test('install clears a latched failed state before start/restart; a refused reset-failed blocks nothing', { skip: LINUX_ONLY }, async (t) => {
  // A reinstall right after systemd gave up: the start-limit budget is still
  // spent and would veto the restart, so install resets the failed latch
  // first. The assertion is on the call order — a fake manager cannot truly
  // veto the restart, so "it would not come up" would test nothing.
  const order = makeService(t);
  await order.service.install({ dataDir: order.dataDir });
  order.calls.length = 0;
  const again = await order.service.install({ dataDir: order.dataDir });
  assert.equal(again.ok, true, again.lines.join('\n'));
  const resetAt = order.calls.indexOf('systemctl --user reset-failed mousecrew-server.service');
  const restartAt = order.calls.indexOf('systemctl --user restart mousecrew-server.service');
  assert.ok(resetAt >= 0 && restartAt >= 0 && resetAt < restartAt,
    `reinstall resets the failed latch before restarting (calls: ${order.calls.join(' | ')})`);

  // First install, the manager does not know the unit yet: reset-failed
  // answers 1 (the real refusal text) — the install walks on regardless and
  // the reset still lands before the start.
  const first = makeService(t, {
    run: (command, args) => {
      first.calls.push([command, ...args].join(' '));
      if (command === 'loginctl') return { status: 0, stdout: 'Linger=yes\n', stderr: '' };
      if (args[1] === 'reset-failed') {
        return { status: 1, stdout: '', stderr: 'Failed to reset failed state of unit mousecrew-server.service: Unit mousecrew-server.service not loaded.' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  const installed = await first.service.install({ dataDir: first.dataDir });
  assert.equal(installed.ok, true, 'a refused reset-failed never blocks the install');
  const fResetAt = first.calls.indexOf('systemctl --user reset-failed mousecrew-server.service');
  const fStartAt = first.calls.indexOf('systemctl --user start mousecrew-server.service');
  assert.ok(fResetAt >= 0 && fStartAt >= 0 && fResetAt < fStartAt, 'first install resets before starting');

  // …and when the start itself fails, that is what gets reported (the
  // reset's own answer is not confused with the outcome).
  const broken = makeService(t, {
    run: (command, args) => {
      if (command === 'loginctl') return { status: 0, stdout: 'Linger=yes\n', stderr: '' };
      if (args[1] === 'reset-failed') return { status: 1, stdout: '', stderr: 'Unit mousecrew-server.service not loaded.' };
      if (args[1] === 'start') return { status: 1, stdout: '', stderr: 'config exploded' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  const failed = await broken.service.install({ dataDir: broken.dataDir });
  assert.equal(failed.ok, false, 'a failed start is still a failed install');
  assert.ok(failed.lines.join('\n').includes('config exploded'), 'the start failure is what is reported');
});

test('uninstall clears the latched failed record too, best-effort', { skip: LINUX_ONLY }, async (t) => {
  const { service, dataDir, calls } = makeService(t);
  await service.install({ dataDir });
  calls.length = 0;
  const done = (await service.uninstall());
  assert.equal(done.ok, true);
  const resetAt = calls.indexOf('systemctl --user reset-failed mousecrew-server.service');
  const reloadAt = calls.lastIndexOf('systemctl --user daemon-reload');
  assert.ok(resetAt >= 0 && resetAt > reloadAt, 'the failed record is cleared after the unit file is gone');
  assert.ok(done.lines.join('\n').includes('服务文件删了'), 'the words are unchanged');

  // The reset being refused (nothing left to clear) never turns the
  // uninstall into a failure.
  const refusing = makeService(t, {
    run: (command, args) => {
      if (command === 'loginctl') return { status: 0, stdout: 'Linger=yes\n', stderr: '' };
      if (args[1] === 'reset-failed') return { status: 1, stdout: '', stderr: 'Unit mousecrew-server.service not loaded.' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  await refusing.service.install({ dataDir: refusing.dataDir });
  const uninstalled = (await refusing.service.uninstall());
  assert.equal(uninstalled.ok, true, 'a refused reset-failed never fails the uninstall');
  assert.equal(uninstalled.code, 0);
  assert.ok(uninstalled.lines.join('\n').includes('数据目录一个字没动'), 'the closing words are unchanged');
});

test('reinstall over the service’s own running backend rewrites and restarts it', { skip: LINUX_ONLY }, async (t) => {
  const live = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: 'test' }));
  });
  await new Promise((resolve) => live.listen(0, '127.0.0.1', resolve));
  t.after(() => { live.closeAllConnections(); live.close(); });
  const { port } = live.address();

  const { service, dataDir, unitFile, calls } = makeService(t, {
    run: (command, args) => {
      calls.push([command, ...args].join(' '));
      if (command === 'loginctl') return { status: 0, stdout: 'Linger=yes\n', stderr: '' };
      if (args.includes('show')) return { status: 0, stdout: `MainPID=${process.pid}\n`, stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  await service.install({ dataDir });
  // The service is now up: the manager reports its MainPID, and the data
  // directory’s record belongs to that same PID.
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify({
    pid: process.pid, address: '127.0.0.1', port, version: 'test',
  }));

  const again = await service.install({ dataDir });
  assert.equal(again.ok, true, again.lines.join('\n'));
  assert.ok(again.lines.some((line) => line.includes('重写')), 'it is a reinstall');
  assert.ok(calls.includes('systemctl --user restart mousecrew-server.service'), 'the running service restarts on the new file');
});

test('a running backend whose PID is not the service’s still blocks the install', { skip: LINUX_ONLY }, async (t) => {
  const live = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: 'test' }));
  });
  await new Promise((resolve) => live.listen(0, '127.0.0.1', resolve));
  t.after(() => { live.closeAllConnections(); live.close(); });
  const { port } = live.address();

  const { service, dataDir, unitFile } = makeService(t, {
    run: (command, args) => {
      if (command === 'loginctl') return { status: 0, stdout: 'Linger=yes\n', stderr: '' };
      if (args.includes('show')) return { status: 0, stdout: 'MainPID=4242\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  await service.install({ dataDir });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify({
    pid: process.pid, address: '127.0.0.1', port, version: 'test',
  }));

  const again = await service.install({ dataDir });
  assert.equal(again.ok, false, 'a hand-run server (its PID is not the service’s MainPID) still blocks');
  assert.ok(again.lines[0].includes(String(process.pid)));
});

test('status reads the port from the installed unit’s data directory, verified against the service PID', { skip: LINUX_ONLY }, async (t) => {
  const shown = [
    'ActiveState=active', 'SubState=running', 'MainPID=4242',
    'NRestarts=0', 'Result=success', 'ActiveEnterTimestamp=Tue 2026-10-14 16:00:00 CST',
  ].join('\n');
  const { service, root, dataDir } = makeService(t, {
    run: (command, args) => {
      if (command === 'loginctl') return { status: 0, stdout: 'Linger=yes\n', stderr: '' };
      if (args.includes('show')) return { status: 0, stdout: shown, stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  const customDir = path.join(root, 'custom-data');
  await service.install({ dataDir: customDir });
  fs.mkdirSync(customDir, { recursive: true });
  fs.writeFileSync(path.join(customDir, 'server.json'), JSON.stringify({ pid: 4242, address: '127.0.0.1', port: 4040, version: 'test' }));
  // A decoy record in another directory belongs to somebody else.
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify({ pid: 9999, address: '127.0.0.1', port: 5050, version: 'test' }));

  const status = (await service.status());
  const text = status.lines.join('\n');
  assert.ok(text.includes('4040'), 'the port comes from the unit’s own data directory');
  assert.ok(!text.includes('5050'), 'another directory’s record is never mixed in');

  // A stale record (some other PID) is not this service’s port.
  fs.writeFileSync(path.join(customDir, 'server.json'), JSON.stringify({ pid: 9999, address: '127.0.0.1', port: 5050, version: 'test' }));
  const stale = (await service.status());
  assert.ok(stale.lines.some((line) => line.includes('对不上')), 'a record that is not this PID is said, not shown as ours');
  assert.ok(!stale.lines.join('\n').includes('端口 5050'));
});

test('uninstall reports a failed stop or disable honestly and keeps the unit for a retry', { skip: LINUX_ONLY }, async (t) => {
  for (const failing of ['stop', 'disable', 'daemon-reload']) {
    const { service, dataDir, unitFile } = makeService(t, {
      run: (command, args) => {
        if (command === 'loginctl') return { status: 0, stdout: 'Linger=yes\n', stderr: '' };
        if (args[1] === failing) return { status: 1, stdout: '', stderr: `${failing} exploded` };
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    await service.install({ dataDir });
    const result = (await service.uninstall());
    assert.equal(result.ok, false, `${failing} failing must not report success`);
    assert.ok(result.lines.join('\n').includes(`${failing} exploded`), `${failing} failure is named`);
    if (failing === 'daemon-reload') {
      assert.equal(fs.existsSync(unitFile), false, 'reload failing after the delete is still said honestly');
    } else {
      assert.equal(fs.existsSync(unitFile), true, `${failing} failing keeps the unit so uninstall can be retried`);
    }
  }
});

test('uninstall stops, disables, deletes the unit, and leaves the data directory untouched', { skip: LINUX_ONLY }, async (t) => {
  const { service, dataDir, unitFile, calls } = makeService(t);
  await service.install({ dataDir });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'keep-me.json'), '{}');

  const result = (await service.uninstall());
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(unitFile), false, 'the unit file is gone');
  assert.ok(calls.includes('systemctl --user stop mousecrew-server.service'));
  assert.ok(calls.includes('systemctl --user disable mousecrew-server.service'));
  assert.ok(fs.existsSync(path.join(dataDir, 'keep-me.json')), 'the data directory is untouched');

  const again = (await service.uninstall());
  assert.equal(again.ok, true, 'uninstalling twice is fine');
  assert.ok(again.lines[0].includes('没装过'));
});

// ── 三个平台各一份：macOS（launchd 用户代理）、Windows（当前用户的计划任务） ──────────
// 用假的 launchctl / 计划任务驱动，⛔ 一次真 launchctl、真计划任务都不碰。
// 装的时候后台还没起：牌子（server.json）要等「启动」那一步才出现，所以假管理器
// 在 bootstrap / /Run 成功那一刻替它写一块真的（真端口、真 /healthz）。

async function health(t, { pid = process.pid, version = 'test' } = {}) {
  const live = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version }));
  });
  await new Promise((resolve) => live.listen(0, '127.0.0.1', resolve));
  t.after(() => { live.closeAllConnections(); live.close(); });
  return { pid, port: live.address().port, version };
}

function writeRecord(dataDir, { pid, port, version }) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify({
    pid, address: '127.0.0.1', port, version,
  }));
}

async function serveRecord(t, dataDir, options = {}) {
  const record = await health(t, options);
  writeRecord(dataDir, record);
  return record.port;
}

// A stateful fake launchd: bootstrap refuses while loaded (real status 5),
// bootout of nothing answers status 3, print answers what the loaded job says.
function macRunner(calls, state = {}) {
  const fake = {
    loaded: false, running: true, pid: process.pid, runs: 0, lastExit: '(never exited)', ...state,
  };
  const run = (command, args) => {
    calls.push([command, ...args].join(' '));
    if (command === 'launchctl') {
      const verb = args[0];
      if (verb === 'bootstrap') {
        if (fake.loaded) return { status: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' };
        fake.loaded = true;
        fake.running = true;
        fake.runs += 1;
        if (typeof fake.onBootstrap === 'function') fake.onBootstrap();
        return { status: 0, stdout: '', stderr: '' };
      }
      if (verb === 'bootout') {
        if (!fake.loaded) return { status: 3, stdout: '', stderr: 'Boot-out failed: 3: No such process' };
        if (typeof fake.onBootout === 'function') fake.onBootout();
        else fake.loaded = false;
        fake.running = false;
        return { status: 0, stdout: '', stderr: '' };
      }
      if (verb === 'print') {
        if (typeof fake.onPrint === 'function') fake.onPrint();
        if (!fake.loaded) {
          return {
            status: 113,
            stdout: 'Bad request.\nCould not find service "com.mousecrew.server" in domain for user gui: 501\n',
            stderr: '',
          };
        }
        if (fake.printFails) return { status: 1, stdout: '', stderr: 'launchctl exploded' };
        const lines = [
          'gui/501/com.mousecrew.server = {',
          '\ttype = LaunchAgent',
          `\tstate = ${fake.printState || (fake.running ? 'running' : 'not running')}`,
        ];
        if (fake.running) lines.push(`\tpid = ${fake.pid}`);
        lines.push(`\truns = ${fake.runs}`);
        lines.push(`\tlast exit code = ${fake.lastExit}`);
        lines.push('\tresource coalition = {', '\t\tstate = active', '\t}');
        lines.push('}');
        return { status: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
      }
    }
    if (command === 'ps') return { status: 0, stdout: '01:23\n', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  run.fake = fake;
  return run;
}

// The only thing status reads out of the agent file is the data directory.
function placeholderPlist(dataDir) {
  return `<key>ProgramArguments</key>
<array>
  <string>run</string>
  <string>--data-dir</string>
  <string>${dataDir}</string>
</array>`;
}

function macService(t, { run, extraEnv = {}, waitForServingMs = 200, waitForBootoutMs = 1500 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-svc-mac-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
  const calls = [];
  const service = new SystemService({
    platform: 'darwin',
    env: { PATH: '/fake/bin:/usr/bin:/bin', HOME: home, ...extraEnv },
    home,
    user: 'tester',
    uid: 501,
    nodePath: '/usr/local/bin/node',
    binPath: '/opt/mousecrew/bin/mousecrew-server.js',
    run: run || macRunner(calls),
    waitForServingMs,
    waitForBootoutMs,
  });
  const dataDir = path.join(root, 'data');
  const plist = path.join(home, 'Library', 'LaunchAgents', 'com.mousecrew.server.plist');
  return { service, root, home, dataDir, plist, calls };
}

test('macOS: install writes the agent, has launchd take it, and waits until the backend answers', async (t) => {
  const record = await health(t);
  const calls = [];
  const run = macRunner(calls);
  const { service, dataDir, plist, home } = macService(t, { run });
  run.fake.onBootstrap = () => {
    run.fake.sawDataDir = fs.existsSync(dataDir);
    writeRecord(dataDir, record);
  };
  const result = await service.install({ dataDir });
  assert.equal(result.ok, true, result.lines.join('\n'));
  assert.equal(run.fake.sawDataDir, true, 'the data directory (where the log lands) is there before launchd is asked');

  const plistText = fs.readFileSync(plist, 'utf8');
  assert.match(plistText, /<string>com\.mousecrew\.server<\/string>/, 'the internal label, never the App name');
  assert.ok(plistText.includes('<string>/usr/local/bin/node</string>'), 'absolute node path');
  assert.ok(plistText.includes('<string>/opt/mousecrew/bin/mousecrew-server.js</string>'), 'absolute script path');
  assert.ok(plistText.includes('<string>run</string>') && plistText.includes('<string>--data-dir</string>'));
  assert.ok(plistText.includes(`<string>${dataDir}</string>`), 'the resolved data directory');
  assert.match(plistText, /<key>RunAtLoad<\/key>\s*<true\/>/, 'starts when the user logs in');
  assert.match(plistText, /<key>SuccessfulExit<\/key>\s*<false\/>/, 'a crash comes back, a clean exit does not');
  assert.match(plistText, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
  assert.ok(plistText.includes(`<string>${path.join(dataDir, 'service.log')}</string>`), 'its output lands in the data directory');
  assert.ok(plistText.includes('<string>/fake/bin:/usr/bin:/bin</string>'), 'the install-time PATH is captured');
  // launchd starts the backend with its own environment: whatever HOME the
  // install was given has to travel in the plist too, or the backend seeds
  // factory seats into the person's real home.
  assert.ok(plistText.includes(`<key>HOME</key>\n    <string>${home}</string>`),
    'the install-time HOME is captured, beside PATH');

  assert.deepEqual(calls.filter((call) => call.startsWith('launchctl')), [
    'launchctl print gui/501/com.mousecrew.server',
    `launchctl bootstrap gui/501 ${plist}`,
  ]);
  assert.ok(result.lines.some((line) => line.includes(`PID ${process.pid}`)), result.lines.join('\n'));
  assert.equal(service._installedDataDir(), dataDir, 'the data directory reads back from the file we wrote');
});

test('macOS: a reinstall boots the old agent out first, rewrites, and says so', async (t) => {
  const record = await health(t);
  const calls = [];
  const run = macRunner(calls);
  const { service, dataDir, plist } = macService(t, { run });
  run.fake.onBootstrap = () => writeRecord(dataDir, record);
  await service.install({ dataDir });
  service.nodePath = '/opt/homebrew/bin/node';
  let printsAfterBootout = 0;
  run.fake.onBootout = () => {
    run.fake.onPrint = () => {
      printsAfterBootout += 1;
      if (printsAfterBootout === 3) run.fake.loaded = false;
    };
  };
  calls.length = 0;
  const again = await service.install({ dataDir });
  assert.equal(again.ok, true, again.lines.join('\n'));
  assert.ok(again.lines.some((line) => line.includes('重写')));
  const bootoutAt = calls.indexOf('launchctl bootout gui/501/com.mousecrew.server');
  const bootstrapAt = calls.findIndex((call) => call.startsWith('launchctl bootstrap'));
  assert.ok(bootoutAt >= 0 && bootstrapAt > bootoutAt, 'bootout lands before bootstrap (a loaded label refuses a second bootstrap)');
  assert.equal(printsAfterBootout, 3, 'bootstrap waits until the old label disappears');
  assert.ok(fs.readFileSync(plist, 'utf8').includes('<string>/opt/homebrew/bin/node</string>'));
  assert.ok(!calls.includes('launchctl bootstrap gui/501 /nowhere'), 'no stray bootstrap');
});

test('macOS: status tells running, still failing, stopped, not loaded and unreadable apart', async (t) => {
  const record = await health(t);
  const up = macService(t);
  up.service._context().run.fake.onBootstrap = () => writeRecord(up.dataDir, record);
  await up.service.install({ dataDir: up.dataDir });
  assert.match((await up.service.status()).lines.join('\n'), /在跑：PID \d+，起来了 1 分钟/, 'running says the PID and how long');

  const failing = macService(t, { run: macRunner([], { loaded: true, runs: 5, running: false, lastExit: '1', printState: 'spawn scheduled' }) });
  fs.mkdirSync(failing.dataDir, { recursive: true });
  fs.writeFileSync(failing.plist, placeholderPlist(failing.dataDir));
  const stuck = (await failing.service.status()).lines.join('\n');
  assert.ok(stuck.includes('一直起不来') && stuck.includes('已经起了 5 次'), stuck);
  assert.ok(stuck.includes('不会停手'), 'never claims launchd gives up — it does not');
  assert.ok(stuck.includes(path.join(failing.dataDir, 'service.log')), 'it says where the log is');

  const stopped = macService(t, { run: macRunner([], { loaded: true, runs: 1, running: false, lastExit: '0' }) });
  fs.mkdirSync(stopped.dataDir, { recursive: true });
  fs.writeFileSync(stopped.plist, placeholderPlist(stopped.dataDir));
  const down = (await stopped.service.status()).lines.join('\n');
  assert.ok(down.includes('没在跑') && down.includes('退出码 0'), down);
  assert.ok(!down.includes('一直起不来'), 'a clean stop is not a give-up');

  const unloaded = macService(t, { run: macRunner([], { loaded: false }) });
  fs.mkdirSync(unloaded.dataDir, { recursive: true });
  fs.writeFileSync(unloaded.plist, placeholderPlist(unloaded.dataDir));
  assert.ok((await unloaded.service.status()).lines.join('\n').includes('没认它'));

  const unreadable = macService(t, { run: macRunner([], { loaded: true, printFails: true }) });
  fs.mkdirSync(unreadable.dataDir, { recursive: true });
  fs.writeFileSync(unreadable.plist, placeholderPlist(unreadable.dataDir));
  const broken = (await unreadable.service.status());
  assert.equal(broken.ok, false);
  assert.ok(broken.lines.join('\n').includes('服务状态读不到'));

  const missing = (await macService(t).service.status());
  assert.equal(missing.ok, true);
  assert.ok(missing.lines[0].includes('没装过'));
});

test('macOS: status shows the port only from the record that belongs to the agent PID', async (t) => {
  const record = await health(t);
  const calls = [];
  const run = macRunner(calls);
  const { service, dataDir } = macService(t, { run });
  run.fake.onBootstrap = () => writeRecord(dataDir, record);
  await service.install({ dataDir });
  assert.ok((await service.status()).lines.join('\n').includes(`端口 ${record.port}`), 'the port is the one the record holds');
  writeRecord(dataDir, { pid: 999999, port: record.port, version: record.version });
  const stale = (await service.status()).lines.join('\n');
  assert.ok(stale.includes('对不上'), stale);
  assert.ok(!stale.includes(`端口 ${record.port}`));
});

test('macOS: install refuses when another backend already owns the data directory', async (t) => {
  const { service, dataDir, plist } = macService(t);
  await serveRecord(t, dataDir);
  const result = await service.install({ dataDir });
  assert.equal(result.ok, false);
  assert.ok(result.lines[0].includes(String(process.pid)), 'the refusal names the running PID');
  assert.equal(fs.existsSync(plist), false, 'nothing was written');
});

test('macOS: uninstall boots the agent out and deletes the file; a refused bootout keeps it', async (t) => {
  const record = await health(t);
  const calls = [];
  const run = macRunner(calls);
  const { service, dataDir, plist } = macService(t, { run });
  run.fake.onBootstrap = () => writeRecord(dataDir, record);
  await service.install({ dataDir });
  calls.length = 0;
  const done = (await service.uninstall());
  assert.equal(done.ok, true, done.lines.join('\n'));
  assert.ok(calls.includes('launchctl bootout gui/501/com.mousecrew.server'));
  assert.equal(fs.existsSync(plist), false, 'the agent file is gone');
  assert.ok(fs.existsSync(path.join(dataDir, 'server.json')), 'the data directory is untouched');
  assert.ok((await service.uninstall()).lines[0].includes('没装过'), 'uninstalling twice is fine');

  const stuckRun = (command, args) => {
    if (command === 'launchctl' && args[0] === 'bootout') return { status: 1, stdout: '', stderr: 'bootout exploded' };
    if (command === 'launchctl' && args[0] === 'print') {
      return { status: 0, stdout: '\tstate = running\n\tpid = 4242\n\truns = 1\n', stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const second = macService(t, { run: stuckRun });
  fs.mkdirSync(second.dataDir, { recursive: true });
  fs.writeFileSync(second.plist, 'placeholder');
  const failed = (await second.service.uninstall());
  assert.equal(failed.ok, false, 'a refused bootout must not report success');
  assert.ok(failed.lines.join('\n').includes('bootout exploded'));
  assert.equal(fs.existsSync(second.plist), true, 'the file stays so uninstall can be retried');
});

test('macOS: uninstall keeps the plist until the delayed bootout really releases the label', async (t) => {
  const run = macRunner([], { loaded: true });
  const { service, plist, dataDir } = macService(t, { run });
  fs.writeFileSync(plist, placeholderPlist(dataDir));
  let printsAfterBootout = 0;
  run.fake.onBootout = () => {
    run.fake.onPrint = () => {
      assert.equal(fs.existsSync(plist), true, 'a still-loaded agent keeps its plist');
      printsAfterBootout += 1;
      if (printsAfterBootout === 3) run.fake.loaded = false;
    };
  };
  const result = await service.uninstall();
  assert.equal(run.fake.loaded, false, 'uninstall deleted the plist while the agent was still loaded');
  assert.equal(result.ok, true, result.lines.join('\n'));
  assert.equal(printsAfterBootout, 3);
  assert.equal(fs.existsSync(plist), false);
});

test('macOS: a bootout that stays loaded or becomes unreadable fails and keeps the plist', async (t) => {
  for (const verb of ['uninstall', 'install']) {
    for (const unreadable of [false, true]) {
      const calls = [];
      const run = macRunner(calls, { loaded: true });
      const { service, plist, dataDir } = macService(t, { run, waitForBootoutMs: 0 });
      fs.writeFileSync(plist, placeholderPlist(dataDir));
      run.fake.onBootout = () => { run.fake.printFails = unreadable; };
      const result = await service[verb]({ dataDir });
      assert.equal(result.ok, false, `${verb}: a pending or unreadable label is not released`);
      assert.equal(result.code, 1);
      assert.match(result.lines.join('\n'), unreadable ? /launchctl exploded/ : /等待超时/);
      assert.equal(fs.existsSync(plist), true, 'failed bootout keeps the plist for retry');
      assert.ok(!calls.some(call => call.startsWith('launchctl bootstrap')), 'no new agent is loaded over the old one');
    }
  }
});

// ── Windows ──────────────────────────────────────────────────────────────────

function windowsRunner(calls, { onCreate } = {}) {
  const fake = { task: null, describeFails: false, backendPid: process.pid, launcherPids: [], killFails: null };
  const run = async (command, args, options = {}) => {
    calls.push([command, ...args].join(' '));
    if (/powershell/i.test(command)) {
      const env = (options && options.env) || {};
      const script = Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');
      if (script.includes("Name = 'wscript.exe'")) {
        if (fake.findFails) {
          return { status: 0, stdout: JSON.stringify({ ok: false, why: fake.findFails }), stderr: '' };
        }
        return { status: 0, stdout: JSON.stringify({ ok: true, pids: fake.launcherPids }), stderr: '' };
      }
      if (script.includes('Win32_Process')) {
        if (fake.findFails) {
          return { status: 0, stdout: JSON.stringify({ ok: false, why: fake.findFails }), stderr: '' };
        }
        const asked = env.MOUSECREW_SVC_NODE && env.MOUSECREW_SVC_BIN && env.MOUSECREW_SVC_DATA;
        // `fake.process` is the command line of a process really running on the
        // box: the real script matches all three strings, so a fixture that
        // answers every question cannot tell “asked with this install’s paths”
        // from “asked with the installed ones”.
        const target = fake.process || null;
        const matched = target
          ? asked && env.MOUSECREW_SVC_NODE === target.nodePath
            && env.MOUSECREW_SVC_BIN === target.binPath
            && env.MOUSECREW_SVC_DATA === target.dataDir
          : Boolean(asked);
        const pid = matched ? fake.backendPid : null;
        return { status: 0, stdout: JSON.stringify({ ok: true, pid: pid === undefined ? null : pid }), stderr: '' };
      }
      if (fake.describeFails) return { status: 1, stdout: '', stderr: 'powershell exploded' };
      if (fake.describeThrows) return { status: 0, stdout: JSON.stringify({ ok: false, why: fake.describeThrows }), stderr: '' };
      // The real script refuses to answer without the task name (and says why),
      // so a call that drops the third argument fails loudly instead of
      // reading back "not installed" — the shape of the box's own answer.
      if (!env.MOUSECREW_SVC_TASK) {
        return { status: 0, stdout: JSON.stringify({ ok: false, why: '没有把计划任务的名字递进来' }), stderr: '' };
      }
      return { status: 0, stdout: JSON.stringify(fake.task || { ok: true, exists: false }), stderr: '' };
    }
    if (/taskkill/i.test(command)) {
      const pid = String(args[args.indexOf('/PID') + 1]);
      if (fake.killFails) return { status: 1, stdout: '', stderr: fake.killFails };
      if (fake.killVanishes) {
        // The process ended between the look at the table and the kill —
        // /End ends the launcher on its own, so this window is real.
        if (String(fake.backendPid) === pid) fake.backendPid = null;
        fake.launcherPids = fake.launcherPids.filter((value) => String(value) !== pid);
        return { status: 1, stdout: '', stderr: `ERROR: The process "${pid}" not found.` };
      }
      if (String(fake.backendPid) === pid) fake.backendPid = null;
      fake.launcherPids = fake.launcherPids.filter((value) => String(value) !== pid);
      return { status: 0, stdout: '', stderr: '' };
    }
    if (/schtasks/i.test(command)) {
      const verb = args[0];
      if (verb === '/Create') {
        if (fake.createFails) return { status: 1, stdout: '', stderr: fake.createFails };
        const xml = fs.readFileSync(args[args.indexOf('/XML') + 1], 'utf16le');
        const task = {
          ok: true,
          exists: true,
          state: 'Ready',
          logon: 'Interactive',
          runLevel: 'Limited',
          userId: 'PC1\\tester',
          command: /<Command>([^<]*)<\/Command>/.exec(xml)?.[1] || '',
          arguments: /<Arguments>([^<]*)<\/Arguments>/.exec(xml)?.[1] || '',
          lastRun: '1999-11-30 00:00:00',
          lastResult: '0x00000000',
        };
        fake.task = onCreate ? onCreate(task) : task;
        return { status: 0, stdout: '', stderr: '' };
      }
      if (!fake.task) return { status: 1, stdout: '', stderr: 'ERROR: The system cannot find the task.' };
      if (verb === '/Run') {
        fake.task.state = 'Running';
        fake.task.lastRun = '2026-11-16 09:00:00';
        if (typeof fake.onRun === 'function') fake.onRun();
        return { status: 0, stdout: '', stderr: '' };
      }
      if (verb === '/End') {
        fake.task.state = 'Ready';
        return { status: 0, stdout: '', stderr: '' };
      }
      if (verb === '/Delete') {
        fake.task = null;
        return { status: 0, stdout: '', stderr: '' };
      }
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  run.fake = fake;
  return run;
}

function windowsService(t, { run, extraEnv = {}, waitForServingMs = 200 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-svc-win-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const localAppData = path.join(root, 'localappdata');
  fs.mkdirSync(home);
  fs.mkdirSync(localAppData);
  const calls = [];
  const service = new SystemService({
    platform: 'win32',
    env: {
      HOME: home,
      LOCALAPPDATA: localAppData,
      COMPUTERNAME: 'PC1',
      USERNAME: 'tester',
      PATH: 'C:\\Windows\\system32',
      ...extraEnv,
    },
    home,
    user: 'tester',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    binPath: 'C:\\Program Files\\mousecrew\\bin\\mousecrew-server.js',
    run: run || windowsRunner(calls),
    waitForServingMs,
  });
  const dataDir = path.join(root, 'data');
  const launcher = path.join(localAppData, 'mousecrew-server', 'launch.vbs');
  return { service, root, home, dataDir, launcher, calls, run: service._context().run };
}

test('Windows: install writes the launcher and the task, checks what the box reads back, and starts it', async (t) => {
  const record = await health(t);
  const { service, dataDir, launcher, calls, run, home } = windowsService(t);
  run.fake.onRun = () => writeRecord(dataDir, record);
  const result = await service.install({ dataDir });
  assert.equal(result.ok, true, result.lines.join('\n'));

  // WSH reads a .vbs in the system code page unless it is UTF-16 with a BOM:
  // a Chinese data directory reaches node as garbage otherwise (measured on the
  // box, cscript and wscript both).
  assert.deepEqual([...fs.readFileSync(launcher).subarray(0, 2)], [0xff, 0xfe], 'the launcher is UTF-16 with a BOM, like the task XML');
  const vbs = fs.readFileSync(launcher, 'utf16le');
  assert.ok(vbs.includes('""C:\\Program Files\\nodejs\\node.exe""'), 'the node path is a quoted VBS string');
  assert.ok(vbs.includes(`--data-dir ""${dataDir}""`), 'the data directory is quoted the same way');
  // 括号是语法的一部分：`code = shell.Run "x", 0, True` 在 VBScript 里是语法错误，
  // 宿主根本不会跑（Windows 那台上 cscript 量到过）。
  // The task runs under the person's account, so their real home is what the
  // backend would read; the launcher hands down the home install was given
  // (USERPROFILE is what os.homedir() reads on Windows, HOME what the rest
  // reads) — the same constraint applies to the macOS plist.
  assert.ok(vbs.includes(`env("HOME") = "${home}"`), 'the install-time HOME reaches the backend');
  assert.ok(vbs.includes(`env("USERPROFILE") = "${home}"`), 'USERPROFILE too — that is what node reads first');
  assert.match(vbs, /^Set env = shell\.Environment\("PROCESS"\)$/m, 'process scope, so the child inherits it');
  assert.match(vbs, /^  code = shell\.Run\(.*, 0, True\)$/m,
    'window style 0 and it waits');
  assert.match(vbs, /^WScript\.Quit code$/m,
    'the backend’s own exit code becomes wscript’s — a task that always “succeeds” is never picked back up');
  // A task’s own RestartOnFailure does not cover a process that exited (measured
  // on the box): the launcher is the supervisor, and its shape is asserted here.
  assert.match(vbs, /^Do$/m, 'the launcher loops');
  assert.match(vbs, /^  If code = 0 Then Exit Do$/m, 'a clean stop ends the loop — nothing is started again');
  assert.match(vbs, /^  WScript\.Sleep 5000$/m, 'a crash or a kill is followed by one more start, five seconds later');
  assert.match(vbs, /^  If quick >= 5 Then Exit Do$/m, 'five quick failures in a row stop trying');
  assert.ok(vbs.includes('WriteState statePath, restarts, code, quick'), 'what it did is left for status to read');
  assert.ok(vbs.includes(`statePath = "${path.join(path.dirname(launcher), 'launcher-state.json')}"`),
    'the state file sits beside the launcher, under the install-time LOCALAPPDATA');
  // Two shapes VBScript rejects and a unit test cannot run: `stop` is a keyword,
  // so `stop = at` kills the whole script (measured on the box — the task stayed
  // "Running" with nothing started), and a ' does not open a string, it starts a
  // comment. Neither may appear as a name in the generated launcher.
  assert.ok(!/^\s*stop\s*=/m.test(vbs), 'no assignment to `stop`: it is a VBScript keyword');
  assert.ok(!/=\s*'/.test(vbs), 'no single-quoted string: a ' + "' starts a comment in VBScript");

  const xml = fs.readFileSync(path.join(path.dirname(launcher), 'task.xml'), 'utf16le');
  assert.match(xml, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.ok(xml.includes('<UserId>PC1\\tester</UserId>'), 'the task belongs to this one user');
  assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/, 'the default 72-hour limit would kill it every three days');
  assert.match(xml, /<RestartOnFailure>\s*<Interval>PT1M<\/Interval>\s*<Count>3<\/Count>/);
  assert.ok(xml.includes('<Command>wscript.exe</Command>'));

  const created = calls.filter((call) => call.startsWith('schtasks.exe'));
  assert.ok(created[0].startsWith('schtasks.exe /Create /TN mousecrew-server /XML '), created[0]);
  assert.ok(created.includes('schtasks.exe /Run /TN mousecrew-server'), 'it starts now');
  assert.ok(result.lines.some((line) => line.includes('起来了')), result.lines.join('\n'));
  assert.equal(service._installedDataDir(), dataDir);
});

test('Windows: a local account that reads back without the computer prefix is still this user', async (t) => {
  // Measured on a real system: XML includes the computer prefix, but readback
  // returns only the local username. Compare accounts to avoid rejecting the same user.
  const record = await health(t);
  const run = windowsRunner([], { onCreate: (task) => ({ ...task, userId: 'tester' }) });
  const { service, dataDir } = windowsService(t, { run });
  run.fake.onRun = () => writeRecord(dataDir, record);
  const result = await service.install({ dataDir });
  assert.equal(result.ok, true, result.lines.join('\n'));
  assert.ok(!result.lines.join('\n').includes('任务属于'), result.lines.join('\n'));
});

test('Windows: a live check registers under its own task name, never the installed one', async (t) => {
  const record = await health(t);
  const { service, dataDir, calls, run } = windowsService(t);
  const describeNames = [];
  const wrapped = (command, args, options = {}) => {
    if (options && options.env && options.env.MOUSECREW_SVC_TASK) {
      describeNames.push(options.env.MOUSECREW_SVC_TASK);
    }
    return run(command, args, options);
  };
  service.run = wrapped;
  service.taskName = 'mousecrew-server-test-mou834';
  run.fake.onRun = () => writeRecord(dataDir, record);

  assert.equal((await service.install({ dataDir })).ok, true);
  assert.ok(describeNames.length >= 1 && describeNames.every((name) => name === 'mousecrew-server-test-mou834'),
    'every read-back asks the box about the test task');
  const taskCalls = calls.filter((call) => /schtasks\.exe \/(Create|Run|End|Delete)/.test(call));
  assert.ok(taskCalls.length >= 2, taskCalls.join('\n'));
  for (const call of taskCalls) {
    assert.ok(call.includes('/TN mousecrew-server-test-mou834'), `every schtasks call names the test task: ${call}`);
  }
  assert.ok(!calls.some((call) => /\/TN mousecrew-server(\s|$)/.test(call)),
    'the installed service is never touched');

  assert.equal((await service.uninstall()).ok, true);
  assert.ok(calls.some((call) => call === 'schtasks.exe /Delete /TN mousecrew-server-test-mou834 /F'), calls.join('\n'));
});

test('Windows: a task read back with a stored password or the wrong user is not installed', async (t) => {
  for (const [name, onCreate, wanted] of [
    ['stored password', (task) => ({ ...task, logon: 'Password' }), 'Interactive'],
    ['wrong user', (task) => ({ ...task, userId: 'PC1\\someone-else' }), 'PC1\\tester'],
  ]) {
    const calls = [];
    const { service, dataDir } = windowsService(t, { run: windowsRunner(calls, { onCreate }) });
    const result = await service.install({ dataDir });
    assert.equal(result.ok, false, name);
    assert.ok(result.lines.join('\n').includes(wanted), `${name}: says what it actually read back`);
  }
});

test('Windows: status tells running, ready-after-a-failure, disabled and unreadable apart', async (t) => {
  const record = await health(t);
  const { service, dataDir, run } = windowsService(t);
  run.fake.onRun = () => writeRecord(dataDir, record);
  assert.equal((await service.install({ dataDir })).ok, true);
  const upText = (await service.status()).lines.join('\n');
  assert.ok(upText.includes('在跑') && upText.includes(`端口 ${record.port}`), upText);

  run.fake.task.state = 'Ready';
  run.fake.task.lastResult = '0x00000001';
  const retry = (await service.status()).lines.join('\n');
  assert.ok(retry.includes('没在跑') && retry.includes('0x00000001'), retry);
  assert.ok(retry.includes('启动器等 5 秒会再起它'), 'it says the launcher will start it again');

  run.fake.task.state = 'Running';
  run.fake.backendPid = null;
  const gone = (await service.status()).lines.join('\n');
  assert.ok(gone.includes('按命令行找不到那个后台进程'), gone);
  assert.ok(!gone.includes(`端口 ${record.port}`), 'no port from a process that is not there');

  run.fake.findFails = '拒绝访问。';
  const unreadableProcesses = (await service.status()).lines.join('\n');
  assert.ok(unreadableProcesses.includes('读不到进程列表') && unreadableProcesses.includes('拒绝访问。'), unreadableProcesses);
  run.fake.findFails = null;
  run.fake.backendPid = record.pid;

  run.fake.task.state = 'Disabled';
  assert.ok((await service.status()).lines.join('\n').includes('被停用了'));

  run.fake.describeFails = true;
  const unreadable = await service.status();
  assert.equal(unreadable.ok, false);
  assert.ok(unreadable.lines.join('\n').includes('服务状态读不到'));

  const missing = await windowsService(t).service.status();
  assert.equal(missing.ok, true);
  assert.ok(missing.lines[0].includes('没装过'));
});

test('Windows: status and failed install read the runtime log path or report it unreadable', async (t) => {
  const runtime = { ...await health(t), address: '127.0.0.1' };
  const up = windowsService(t);
  const logFile = path.join(up.root, '中文 实际日志', 'backend.jsonl');
  up.run.fake.onRun = () => {
    fs.mkdirSync(up.dataDir, { recursive: true });
    fs.writeFileSync(path.join(up.dataDir, 'server.json'), JSON.stringify({ ...runtime, logFile }));
  };
  assert.equal((await up.service.install({ dataDir: up.dataDir })).ok, true);
  assert.ok((await up.service.status()).lines.includes(`日志：${logFile}`));
  for (const content of [JSON.stringify(runtime), '{broken', null]) {
    const file = path.join(up.dataDir, 'server.json');
    if (content === null) fs.unlinkSync(file);
    else fs.writeFileSync(file, content);
    assert.ok((await up.service.status()).lines.some(line => line.startsWith('日志：读不到')));
  }

  const failed = windowsService(t, { waitForServingMs: 0 });
  failed.run.fake.onRun = () => {
    fs.mkdirSync(failed.dataDir, { recursive: true });
    fs.writeFileSync(path.join(failed.dataDir, 'server.json'), JSON.stringify({ ...runtime, port: 0, logFile }));
  };
  const result = await failed.service.install({ dataDir: failed.dataDir });
  assert.equal(result.ok, false);
  assert.ok(result.lines.includes(`日志：${logFile}`));
  fs.unlinkSync(path.join(failed.dataDir, 'server.json'));
  failed.run.fake.onRun = null;
  const missing = await failed.service.install({ dataDir: failed.dataDir });
  assert.equal(missing.ok, false);
  assert.ok(missing.lines.some(line => line.startsWith('日志：读不到')));
});

test('Windows: a same-named task that runs another command is not ours — both verbs leave it alone', async (t) => {
  const { service, calls, run } = windowsService(t);
  run.fake.task = {
    ok: true, exists: true, state: 'Running', logon: 'Interactive', runLevel: 'Limited', userId: 'PC1\\tester',
    command: 'node.exe', arguments: '"C:\\somewhere\\else.js"', lastRun: '2026-11-16 09:00:00', lastResult: '0x00000000',
  };
  const status = await service.status();
  assert.equal(status.ok, false, 'a stranger task is not reported as our service');
  assert.ok(status.lines.join('\n').includes('同名'));
  const uninstall = (await service.uninstall());
  assert.equal(uninstall.ok, false);
  assert.ok(!calls.some((call) => call.includes('/Delete')), 'a stranger task is never deleted');
});

test('Windows: a second install rewrites the launcher and the task with the new paths and restarts it', async (t) => {
  const record = await health(t);
  const { service, dataDir, launcher, calls, run } = windowsService(t);
  run.fake.onRun = () => writeRecord(dataDir, record);
  assert.equal((await service.install({ dataDir })).ok, true);
  fs.writeFileSync(path.join(path.dirname(launcher), 'launcher-state.json'), '{"restarts":3,"lastExit":1,"quick":0}');
  service.nodePath = 'C:\\Program Files\\nodejs22\\node.exe';
  calls.length = 0;
  const again = await service.install({ dataDir });
  assert.equal(again.ok, true, again.lines.join('\n'));
  assert.ok(again.lines.some((line) => line.includes('重写')), again.lines.join('\n'));
  assert.ok(fs.readFileSync(launcher, 'utf16le').includes('nodejs22'), 'the launcher carries this install’s node');
  assert.equal(fs.existsSync(path.join(path.dirname(launcher), 'launcher-state.json')), false,
    'the previous install’s restart count is not carried over');
  const created = calls.findIndex((call) => call.startsWith('schtasks.exe /Create'));
  const ended = calls.indexOf('schtasks.exe /End /TN mousecrew-server');
  const started = calls.indexOf('schtasks.exe /Run /TN mousecrew-server');
  assert.ok(created >= 0, 'the task is registered again');
  assert.ok(started > created, 'the new definition is started, not the old one left running');
  assert.ok(ended < 0 || ended < started, 'if an old instance was still running it was ended first');
});

for (const field of ['nodePath', 'binPath']) {
  for (const state of ['Running', 'Ready']) {
    test(`Windows: changing ${field} stops the old identity before Run after Create reads ${state}`, async (t) => {
      const old = await health(t);
      const fresh = await health(t, { pid: process.ppid });
      const calls = [];
      const run = windowsRunner(calls, { onCreate: (task) => ({ ...task, state }) });
      const { service, dataDir, launcher } = windowsService(t, { run });
      run.fake.onRun = () => writeRecord(dataDir, old);
      assert.equal((await service.install({ dataDir })).ok, true);
      run.fake.process = { nodePath: service.nodePath, binPath: service.binPath, dataDir };
      service[field] = field === 'nodePath' ? 'C:\\new node\\node.exe' : 'C:\\new crew\\server.js';
      const before = await service.status();
      assert.ok(before.lines.join('\n').includes(`在跑：PID ${old.pid}`), before.lines.join('\n'));
      run.fake.launcherPids = [4242];
      run.fake.onRun = () => {
        assert.equal(run.fake.backendPid, null, 'old backend exits before /Run');
        assert.deepEqual(run.fake.launcherPids, [], 'old launcher exits before /Run');
        run.fake.process = { nodePath: service.nodePath, binPath: service.binPath, dataDir };
        run.fake.backendPid = fresh.pid;
        writeRecord(dataDir, fresh);
      };
      calls.length = 0;
      const again = await service.install({ dataDir });
      assert.equal(again.ok, true, again.lines.join('\n'));
      const killed = calls.indexOf(`taskkill.exe /PID ${old.pid} /F`);
      assert.ok(killed >= 0, 'old backend is ended using its installed identity');
      assert.ok(killed > calls.indexOf('taskkill.exe /PID 4242 /F'), 'launcher exits first');
      assert.ok(calls.indexOf('schtasks.exe /Run /TN mousecrew-server') > killed, 'old backend exits before /Run');
      assert.ok(again.lines.join('\n').includes(`PID ${fresh.pid}`), again.lines.join('\n'));
      assert.notEqual(fresh.pid, old.pid);
      assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'server.json'))).pid, fresh.pid);
      assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(launcher), 'service.json')))[field], service[field]);
      assert.ok(fs.readFileSync(launcher, 'utf16le').includes(service[field]));
    });
  }
}

test('Windows: a failed stop during reinstall keeps the old installed identity', async (t) => {
  const record = await health(t);
  const { service, dataDir, launcher, calls, run } = windowsService(t);
  run.fake.onRun = () => writeRecord(dataDir, record);
  assert.equal((await service.install({ dataDir })).ok, true);
  const file = path.join(path.dirname(launcher), 'service.json');
  const own = JSON.parse(fs.readFileSync(file));
  run.fake.process = own;
  service.nodePath = 'C:\\new node\\node.exe';
  run.fake.killFails = 'Access is denied.';
  calls.length = 0;
  const result = await service.install({ dataDir });
  assert.equal(result.ok, false, result.lines.join('\n'));
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), own, 'failed stop keeps the old installed identity');
  assert.ok(result.lines.join('\n').includes('Access is denied.'));
  assert.ok(!calls.includes('schtasks.exe /Run /TN mousecrew-server'));
});

test('Windows: a refused Create during reinstall keeps the old installed identity', async (t) => {
  const record = await health(t);
  const { service, dataDir, launcher, calls, run } = windowsService(t);
  run.fake.onRun = () => writeRecord(dataDir, record);
  assert.equal((await service.install({ dataDir })).ok, true);
  const file = path.join(path.dirname(launcher), 'service.json');
  const own = JSON.parse(fs.readFileSync(file));
  run.fake.process = own;
  service.binPath = 'C:\\new crew\\server.js';
  run.fake.createFails = 'Access is denied.';
  calls.length = 0;
  const result = await service.install({ dataDir });
  assert.equal(result.ok, false, result.lines.join('\n'));
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), own);
  assert.ok(!calls.some(call => /taskkill|\/Run|\/End/.test(call)), 'a refused Create leaves the old process alone');
});

test('Windows: a task that is stopped does not make a hand-run backend in its data directory its own', async (t) => {
  const record = await health(t);
  const { service, dataDir, calls, run } = windowsService(t);
  run.fake.onRun = () => writeRecord(dataDir, record);
  assert.equal((await service.install({ dataDir })).ok, true);
  // The task sits Ready while that same data directory is held by a backend
  // someone started by hand: a reinstall must refuse, not start a second one.
  run.fake.task.state = 'Ready';
  calls.length = 0;
  const again = await service.install({ dataDir });
  assert.equal(again.ok, false, again.lines.join('\n'));
  assert.ok(again.lines[0].includes(String(record.pid)), 'the refusal names the running PID');
  assert.ok(!calls.some((call) => call.startsWith('schtasks.exe /Run')), 'nothing was started over it');
});

test('Windows: a task store that cannot be read is said, never mistaken for “nothing installed”', async (t) => {
  const { service, dataDir, run } = windowsService(t);
  run.fake.describeThrows = 'Access is denied.';
  const status = await service.status();
  assert.equal(status.ok, false, status.lines.join('\n'));
  assert.ok(status.lines.join('\n').includes('Access is denied.'), status.lines.join('\n'));
  const uninstall = await service.uninstall();
  assert.equal(uninstall.ok, false);
  assert.ok(uninstall.lines.join('\n').includes('Access is denied.'));
  const install = await service.install({ dataDir });
  assert.equal(install.ok, false, install.lines.join('\n'));
  assert.ok(install.lines.join('\n').includes('Access is denied.'), 'install says what the box answered');
});

test('Windows: uninstall ends and deletes the task and the launcher, keeps the data directory', async (t) => {
  const record = await health(t);
  const { service, dataDir, launcher, calls, run } = windowsService(t);
  run.fake.onRun = () => writeRecord(dataDir, record);
  assert.equal((await service.install({ dataDir })).ok, true);
  calls.length = 0;
  const done = await service.uninstall();
  assert.equal(done.ok, true, done.lines.join('\n'));
  assert.ok(calls.includes('schtasks.exe /End /TN mousecrew-server'), 'a running instance is ended before the task goes');
  assert.ok(calls.includes('schtasks.exe /Delete /TN mousecrew-server /F'));
  // /End ends the task; the backend is the launcher’s child and can outlive it.
  assert.ok(calls.some((call) => call.startsWith(`taskkill.exe /PID ${record.pid} /F`)),
    'the backend the launcher started is finished by the process status would name');
  assert.equal(fs.existsSync(launcher), false, 'the launcher is gone');
  assert.equal(fs.existsSync(path.join(path.dirname(launcher), 'launcher-state.json')), false, 'the launcher’s state file too');
  assert.ok(fs.existsSync(path.join(dataDir, 'server.json')), 'the data directory is untouched');
  assert.ok((await service.uninstall()).lines[0].includes('没装过'));
});

test('Windows: status says how often the launcher started the backend again, and when it stopped trying', async (t) => {
  const record = await health(t);
  const { service, dataDir, launcher, run } = windowsService(t);
  run.fake.onRun = () => writeRecord(dataDir, record);
  assert.equal((await service.install({ dataDir })).ok, true);
  const stateFile = path.join(path.dirname(launcher), 'launcher-state.json');
  const say = (state) => fs.writeFileSync(stateFile, JSON.stringify(state));

  // The task scheduler counts nothing here; the number is the launcher's own.
  run.fake.task.state = 'Running';
  say({ restarts: 2, lastExit: 1, quick: 1 });
  const restarted = (await service.status()).lines.join('\n');
  assert.ok(restarted.includes('崩了以后被拉起来过 2 次（最后一次退出码 1）'), restarted);

  run.fake.task.state = 'Ready';
  run.fake.task.lastResult = '0x00000001';
  const waiting = (await service.status()).lines.join('\n');
  assert.ok(waiting.includes('没在跑（它上次退出是 0x00000001') && waiting.includes('启动器等 5 秒会再起它'), waiting);

  say({ restarts: 5, lastExit: 1, quick: 5 });
  const stuck = (await service.status()).lines.join('\n');
  assert.ok(stuck.includes('一直起不来') && stuck.includes('已经重起 5 次'), stuck);
  assert.ok(!stuck.includes('会再起它'), 'it does not promise a start that will not come');

  fs.unlinkSync(stateFile);
  const never = (await service.status()).lines.join('\n');
  assert.ok(never.includes('启动器还没记过'), never);
});

test('Windows: the quick-failure limit records only restarts that actually run', { skip: process.platform !== 'win32', timeout: 35_000 }, async (t) => {
  const { GIVE_UP_AFTER_QUICK_FAILURES } = require('../src/lib/system-service-windows-launcher');
  const record = await health(t);
  const { service, root, home, dataDir, launcher, run } = windowsService(t);
  const backend = path.join(root, 'fail.js');
  const startsFile = path.join(root, 'starts.txt');
  fs.writeFileSync(backend, 'require("node:fs").appendFileSync(require("node:path").join(__dirname, "starts.txt"), "start\\n"); process.exit(1);');
  service.nodePath = process.execPath;
  service.binPath = backend;
  run.fake.onRun = () => writeRecord(dataDir, record);
  assert.equal((await service.install({ dataDir })).ok, true);
  const realRun = commandRunner({ ...process.env, ...service.env, USERPROFILE: home, PATH: process.env.PATH }, null);
  const result = await realRun(path.join(process.env.SystemRoot, 'System32', 'cscript.exe'), ['//B', '//Nologo', launcher]);
  assert.equal(result.status, 1, result.stderr);
  const starts = fs.readFileSync(startsFile, 'utf8').trim().split('\n').length;
  const state = JSON.parse(fs.readFileSync(path.join(path.dirname(launcher), 'launcher-state.json')));
  assert.equal(starts, GIVE_UP_AFTER_QUICK_FAILURES);
  assert.equal(state.restarts, starts - 1, 'the quick-failure limit does not count a restart that never ran');
  assert.equal(state.quick, GIVE_UP_AFTER_QUICK_FAILURES);
  run.fake.task.state = 'Ready';
  const status = await service.status();
  assert.ok(status.lines.some(line => line.includes(`已经重起 ${starts - 1} 次`)), status.lines.join('\n'));
  assert.ok(status.lines.some(line => line.includes('启动器停手了')), status.lines.join('\n'));
  assert.ok(status.lines.some(line => line.includes(`拉起来过 ${starts - 1} 次`)), status.lines.join('\n'));
});

test('Windows: a backend the task’s end did not take down is named and not deleted over', async (t) => {
  const record = await health(t);
  const { service, dataDir, launcher, calls, run } = windowsService(t);
  run.fake.onRun = () => writeRecord(dataDir, record);
  assert.equal((await service.install({ dataDir })).ok, true);
  calls.length = 0;
  run.fake.killFails = '拒绝访问。';
  const done = await service.uninstall();
  assert.equal(done.ok, false, done.lines.join('\n'));
  assert.ok(done.lines.join('\n').includes('结束不掉') && done.lines.join('\n').includes('拒绝访问。'), done.lines.join('\n'));
  assert.ok(!calls.some((call) => call.startsWith('schtasks.exe /Delete')), 'the task is left in place so a second try can finish it');
  assert.ok(fs.existsSync(launcher), 'nothing was deleted over a live backend');
});

test('Windows: uninstall ends the launcher loop before the backend, or it would only start it again', async (t) => {
  const record = await health(t);
  const { service, dataDir, calls, run } = windowsService(t);
  run.fake.onRun = () => writeRecord(dataDir, record);
  assert.equal((await service.install({ dataDir })).ok, true);
  calls.length = 0;
  run.fake.launcherPids = [4242];
  const done = await service.uninstall();
  assert.equal(done.ok, true, done.lines.join('\n'));
  const loop = calls.indexOf('taskkill.exe /PID 4242 /F');
  const backend = calls.findIndex((call) => call.startsWith(`taskkill.exe /PID ${record.pid} /F`));
  assert.ok(loop >= 0, calls.join('\n'));
  assert.ok(backend > loop, 'the loop goes first — a backend killed under a live loop is back five seconds later');
  assert.ok(calls.findIndex((call) => call.startsWith('schtasks.exe /Delete')) > backend, 'the task is deleted last');
});

test('Windows: a process /End already took down is settled, not reported as missing', async (t) => {
  // The box answered `ERROR: The process "3300" not found` for a launcher that
  // was really gone, and uninstall gave up with the task left in place. A
  // failed kill is only settled once a fresh look at the table agrees.
  const record = await health(t);
  const { service, dataDir, launcher, calls, run } = windowsService(t);
  run.fake.onRun = () => writeRecord(dataDir, record);
  assert.equal((await service.install({ dataDir })).ok, true);
  calls.length = 0;
  run.fake.launcherPids = [3300];
  run.fake.killVanishes = true;
  const done = await service.uninstall();
  assert.equal(done.ok, true, done.lines.join('\n'));
  assert.ok(calls.includes('taskkill.exe /PID 3300 /F'), calls.join('\n'));
  assert.ok(calls.some((call) => call.startsWith('schtasks.exe /Delete')), 'the task is deleted once both are gone');
  assert.equal(fs.existsSync(launcher), false, 'the launcher file goes too');
});

test('Windows: “not found” from taskkill is a failure while the process is still in the table', async (t) => {
  const record = await health(t);
  const { service, dataDir, launcher, calls, run } = windowsService(t);
  run.fake.onRun = () => writeRecord(dataDir, record);
  assert.equal((await service.install({ dataDir })).ok, true);
  calls.length = 0;
  // The wording alone never settles it: the process list still has the launcher.
  run.fake.launcherPids = [3300];
  run.fake.killFails = 'ERROR: The process "3300" not found.';
  const done = await service.uninstall();
  assert.equal(done.ok, false, done.lines.join('\n'));
  assert.ok(done.lines.join('\n').includes('启动器（PID 3300）还在'), done.lines.join('\n'));
  assert.ok(!calls.some((call) => call.startsWith('schtasks.exe /Delete')), 'the task stays');
  assert.ok(fs.existsSync(launcher), 'nothing is deleted over a launcher that is still there');
});

test('Windows: a backend /End already took down is settled too, not reported as missing', async (t) => {
  // Only the backend is left (the launcher is already gone), and it ends
  // between the look at the table and the kill — the same window that made
  // uninstall refuse on the box, one step later.
  const record = await health(t);
  const { service, dataDir, launcher, calls, run } = windowsService(t);
  run.fake.onRun = () => writeRecord(dataDir, record);
  assert.equal((await service.install({ dataDir })).ok, true);
  calls.length = 0;
  run.fake.launcherPids = [];
  run.fake.killVanishes = true;
  const done = await service.uninstall();
  assert.equal(done.ok, true, done.lines.join('\n'));
  assert.ok(calls.includes(`taskkill.exe /PID ${record.pid} /F`), calls.join('\n'));
  assert.ok(calls.some((call) => call.startsWith('schtasks.exe /Delete')), 'the task is deleted once the backend is gone');
  assert.equal(fs.existsSync(launcher), false, 'the launcher file goes too');
});

// ── 两条路径编码各一条，和「写不进去就拒」 ─────────────────────────────────────

test('macOS: spaces, quotes, $ and Chinese in every path land literally and read back', async (t) => {
  const record = await health(t);
  const calls = [];
  const run = macRunner(calls);
  const { service, root, plist } = macService(t, { run });
  service.nodePath = '/opt/my node$';
  service.binPath = '/opt/cr"ew/bin/mousecrew-server.js';
  const spaced = path.join(root, '我的 数据-${UNSET}');
  run.fake.onBootstrap = () => writeRecord(spaced, record);
  const result = await service.install({ dataDir: spaced });
  assert.equal(result.ok, true, result.lines.join('\n'));
  const text = fs.readFileSync(plist, 'utf8');
  assert.ok(text.includes('<string>/opt/my node$</string>'), 'a literal $ survives in a plist string');
  assert.ok(text.includes('<string>/opt/cr"ew/bin/mousecrew-server.js</string>'));
  assert.ok(text.includes(`<string>${spaced}</string>`));
  assert.equal(service._installedDataDir(), spaced, 'the data directory round-trips literally');
});

test('macOS and Windows: a path with a newline is refused before anything is written', async (t) => {
  const mac = macService(t);
  const bad = await mac.service.install({ dataDir: '/tmp/evil\nExecStartPost=/bin/sh' });
  assert.equal(bad.ok, false);
  assert.ok(bad.lines[0].includes('换行'), bad.lines.join('\n'));
  assert.equal(fs.existsSync(mac.plist), false, 'nothing was written');

  const win = windowsService(t);
  const refused = await win.service.install({ dataDir: 'C:\\evil\r\nmore' });
  assert.equal(refused.ok, false, refused.lines.join('\n'));
  assert.ok(refused.lines[0].includes('换行'), refused.lines.join('\n'));
  assert.equal(fs.existsSync(win.launcher), false, 'nothing was written');
});

test('Windows: a quote in a path is escaped per VBScript, and the launcher carries the exact command', async (t) => {
  const record = await health(t);
  const { service, dataDir, launcher, run } = windowsService(t);
  service.nodePath = 'C:\\Program Files\\no"de\\node.exe';
  run.fake.onRun = () => writeRecord(dataDir, record);
  const result = await service.install({ dataDir });
  assert.equal(result.ok, true, result.lines.join('\n'));
  const literal = /shell\.Run\((".*"), 0, True\)/.exec(fs.readFileSync(launcher, 'utf16le'))?.[1];
  assert.ok(literal, 'the launcher has one Run line');
  // A VBS string escapes a quote by doubling it — undo that and the command
  // line is byte for byte what we meant.
  const command = literal.slice(1, -1).replace(/""/g, '"');
  const quoted = (value) => `"${value.replace(/"/g, '""')}"`;
  assert.equal(command, `${quoted(service.nodePath)} ${quoted('C:\\Program Files\\mousecrew\\bin\\mousecrew-server.js')} run --data-dir ${quoted(dataDir)}`);
});

test('the default runner awaits commands, merges their environment, and preserves exit and spawn failures', async () => {
  const run = commandRunner({ KEEP: 'base', MOUSECREW_SVC_TASK: 'from-base' }, null);
  const out = await run(process.execPath, ['-e', 'process.stdout.write(`${process.env.KEEP}/${process.env.MOUSECREW_SVC_TASK}`)'], {
    env: { ...process.env, KEEP: 'base', MOUSECREW_SVC_TASK: 'from-call' },
  });
  assert.equal(out.status, 0, String(out.stderr));
  assert.equal(out.stdout, 'base/from-call', 'the third argument reaches the child');
  const exited = await run(process.execPath, ['-e', 'process.stderr.write("gone"); process.exit(3)']);
  assert.equal(exited.status, 3);
  assert.equal(exited.error, undefined);
  assert.equal(exited.stderr, 'gone');
  const missing = await run(path.join(os.tmpdir(), `mousecrew-missing-${process.pid}`, 'command'), []);
  assert.equal(missing.status, null);
  assert.equal(missing.error.code, 'ENOENT');
});

for (const [platform, create] of [['darwin', macService], ['win32', windowsService]]) {
  test(`${platform}: App login item on refuses install before any write or system command`, async t => {
    const f = create(t), paths = require('../kit/core/startup/startupPaths');
    const marker = paths.loginItemFile(f.home);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, '{"enabled":true}\n');
    const before = fs.readdirSync(f.root, { recursive: true }).sort();
    const result = await f.service.install({ dataDir: f.dataDir });
    assert.equal(result.ok, false); assert.match(result.lines.join('\n'), /全局设置里关掉/);
    assert.ok(result.lines.join('\n').includes(marker));
    assert.deepEqual(f.calls, []);
    assert.deepEqual(fs.readdirSync(f.root, { recursive: true }).sort(), before);
    assert.equal(fs.readFileSync(marker, 'utf8'), '{"enabled":true}\n');
  });
  for (const markerState of ['off', 'missing', 'unreadable']) test(`${platform}: App snapshot ${markerState} keeps normal install`, async t => {
    const calls = [], run = platform === 'darwin' ? macRunner(calls) : windowsRunner(calls);
    const f = create(t, { run }), paths = require('../kit/core/startup/startupPaths');
    const marker = paths.loginItemFile(f.home);
    if (markerState !== 'missing') {
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      if (markerState === 'unreadable') fs.mkdirSync(marker);
      else fs.writeFileSync(marker, '{"enabled":false}\n');
    }
    const record = await health(t);
    if (platform === 'darwin') run.fake.onBootstrap = () => writeRecord(f.dataDir, record);
    else run.fake.onRun = () => writeRecord(f.dataDir, record);
    const result = await f.service.install({ dataDir: f.dataDir });
    assert.equal(result.ok, true, result.lines.join('\n'));
    assert.equal(fs.existsSync(platform === 'darwin' ? f.plist : f.launcher), true);
    assert.ok(calls.length > 0);
  });
}

test('Linux ignores the desktop login-item snapshot', { skip: LINUX_ONLY }, async t => {
  const f = makeService(t), paths = require('../kit/core/startup/startupPaths');
  fs.mkdirSync(paths.home(f.home), { recursive: true });
  fs.writeFileSync(paths.loginItemFile(f.home), '{"enabled":true}\n');
  assert.equal((await f.service.install({ dataDir: f.dataDir })).ok, true);
  assert.equal(fs.existsSync(f.unitFile), true);
});

test('a platform with no implementation declines all three verbs and writes nothing', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-svc-none-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const service = new SystemService({ platform: 'freebsd', env: { HOME: home }, home, user: 'tester', binPath: '/opt/x.js' });
  for (const verb of ['install', 'status', 'uninstall']) {
    const result = verb === 'install' ? await service.install({ dataDir: path.join(root, 'data') }) : await service[verb]();
    assert.equal(result.ok, false, verb);
    assert.ok(result.lines[0].includes('只认 Linux、macOS、Windows'), verb);
  }
  assert.equal(fs.existsSync(path.join(home, 'Library')), false, 'nothing was written');
});
