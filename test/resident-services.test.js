const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const ResidentServices = require('../src/lib/ResidentServices');

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-services-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function service(overrides = {}) {
  return {
    id: 'probe', name: 'Probe', launchdLabel: 'com.mousecrew.probe', logs: [], ...overrides,
  };
}

function writeRegistry(dir, services) {
  fs.writeFileSync(path.join(dir, 'resident-services.json'), JSON.stringify({ services }));
}

function commandResult(overrides = {}) {
  return { status: 0, stdout: '', stderr: '', error: null, timedOut: false, ...overrides };
}

function running(pid = 101, runs = 1) {
  return commandResult({
    stdout: `\tstate = running\n\truns = ${runs}\n\tpid = ${pid}\n\tlast exit code = (never exited)\n\t\tstate = active\n`,
  });
}

test('the registry is absent by default, validates as one unit, and is read again for every list', async t => {
  const dir = directory(t);
  const calls = [];
  const resident = new ResidentServices({ platform: 'darwin',
    directory: dir, uid: 501,
    run: async (_command, args) => { calls.push(args); return running(); },
  });
  assert.deepEqual(resident.readRegistry(), { ok: true, services: [] });

  const firstLog = path.join(dir, 'first.log');
  writeRegistry(dir, [service({ logs: [firstLog] })]);
  const first = await resident.list();
  assert.deepEqual(first.registry, { ok: true });
  assert.equal(first.services[0].logs, 1);
  assert.equal(first.services[0].launchd.state, 'running');

  writeRegistry(dir, [service({ id: 'changed', launchdLabel: 'com.mousecrew.changed', logs: [] })]);
  const second = await resident.list();
  assert.equal(second.services[0].id, 'changed');
  assert.equal(second.services[0].logs, 0);
  assert.deepEqual(calls.map(args => args[1]), [
    'gui/501/com.mousecrew.probe', 'gui/501/com.mousecrew.changed',
  ]);
});

test('registry validation rejects every contracted malformed shape without keeping good siblings', async t => {
  const dir = directory(t);
  const file = path.join(dir, 'resident-services.json');
  const valid = service();
  const cases = [
    ['not JSON', '{', /不是合法 JSON/],
    ['root type', JSON.stringify([]), /必须是对象/],
    ['services type', JSON.stringify({ services: {} }), /services 必须是数组/],
    ['service type', JSON.stringify({ services: [null] }), /services\[0\]/],
    ['id syntax', JSON.stringify({ services: [service({ id: 'Bad ID' })] }), /services\[0\]\.id/],
    ['duplicate id', JSON.stringify({ services: [valid, valid] }), /services\[1\]\.id.*重复/],
    ['name type', JSON.stringify({ services: [service({ name: 7 })] }), /services\[0\]\.name/],
    ['launchd label type', JSON.stringify({ services: [service({ launchdLabel: null })] }), /launchdLabel/],
    ['both names missing', JSON.stringify({ services: [{ id: 'p', name: 'P', logs: [] }] }), /services\[0\].*launchdLabel 和 scheduledTask/],
    ['scheduled task name type', JSON.stringify({ services: [service({ scheduledTask: 5 })] }), /services\[0\]\.scheduledTask/],
    ['empty scheduled task name', JSON.stringify({ services: [service({ scheduledTask: '  ' })] }), /services\[0\]\.scheduledTask/],
    ['health type', JSON.stringify({ services: [service({ health: [] })] }), /health/],
    ['health URL type', JSON.stringify({ services: [valid, service({ id: 'bad-url', health: { url: ['http://127.0.0.1/'], bearerKeyFile: '/tmp/key' } })] }), /services\[1\]\.health\.url.*字符串/],
    ['health URL syntax', JSON.stringify({ services: [service({ health: { url: 'nope', bearerKeyFile: '/tmp/key' } })] }), /health\.url/],
    ['non-loopback URL', JSON.stringify({ services: [service({ health: { url: 'http://example.com/', bearerKeyFile: '/tmp/key' } })] }), /只允许本机/],
    ['relative key path', JSON.stringify({ services: [service({ health: { url: 'http://127.0.0.1/', bearerKeyFile: 'key' } })] }), /bearerKeyFile/],
    ['logs type', JSON.stringify({ services: [service({ logs: '/tmp/log' })] }), /logs 必须是数组/],
    ['too many logs', JSON.stringify({ services: [service({ logs: ['/1', '/2', '/3', '/4', '/5'] })] }), /最多 4 个/],
    ['relative log path', JSON.stringify({ services: [service({ logs: ['relative.log'] })] }), /绝对路径/],
  ];
  for (const [name, contents, pattern] of cases) {
    await t.test(name, () => {
      fs.writeFileSync(file, contents);
      const result = new ResidentServices({ platform: 'darwin', directory: dir }).readRegistry();
      assert.equal(result.ok, false);
      assert.match(result.error, pattern);
      assert.equal(Object.hasOwn(result, 'services'), false);
    });
  }

  fs.writeFileSync(file, JSON.stringify({ services: [valid, service({ id: 'Bad ID' })] }));
  const listed = await new ResidentServices({ platform: 'darwin',
    directory: dir, run: () => { throw new Error('invalid registries must not be queried'); },
  }).list();
  assert.equal(listed.registry.ok, false);
  assert.match(listed.registry.error, /services\[1\]\.id/);
  assert.deepEqual(listed.services, []);

  writeRegistry(dir, [
    service({ id: 'ipv4', health: { url: 'http://127.0.0.1:1/a', bearerKeyFile: '/tmp/a' } }),
    service({ id: 'host', health: { url: 'https://localhost/a', bearerKeyFile: '/tmp/b' } }),
    service({ id: 'ipv6', health: { url: 'http://[::1]:1/a', bearerKeyFile: '/tmp/c' } }),
  ]);
  assert.equal(new ResidentServices({ platform: 'darwin', directory: dir }).readRegistry().ok, true);

  writeRegistry(dir, [{ id: 'win', name: 'Windows 上的', scheduledTask: '\\mousecrew-w9c\\demo', logs: [] }]);
  assert.equal(new ResidentServices({ platform: 'darwin', directory: dir }).readRegistry().ok, true);
});

test('launchctl parsing maps all five states, ignores nested state, and passes only the minimal environment', async t => {
  const dir = directory(t);
  const input = service();
  const cases = [
    ['running', running(321, 4), { state: 'running', pid: 321, runs: 4, lastExitCode: null, raw: 'running' }],
    ['not_running', commandResult({ stdout: '\tstate = spawn scheduled\n\truns = 5\n\tlast exit code = 1\n\t\tstate = active\n' }),
      { state: 'not_running', pid: null, runs: 5, lastExitCode: 1, raw: 'spawn scheduled' }],
    ['not_loaded', commandResult({ status: 113, stderr: 'Could not find service "fixture" in domain for user gui: 501' }),
      { state: 'not_loaded', pid: null, runs: null, lastExitCode: null, raw: null }],
    ['unsupported', commandResult({ status: null, error: Object.assign(new Error('missing'), { code: 'ENOENT' }) }),
      { state: 'unsupported', pid: null, runs: null, lastExitCode: null, raw: null }],
    ['unknown', commandResult({ stdout: '\tstate = waiting\n\truns = 2\n\t\tstate = active\n' }),
      { state: 'unknown', pid: null, runs: 2, lastExitCode: null, raw: 'waiting' }],
  ];
  for (const [name, result, expected] of cases) {
    await t.test(name, async () => {
      let invocation;
      const resident = new ResidentServices({ platform: 'darwin',
        directory: dir, uid: 501,
        env: { PATH: '/bin', HOME: '/tmp/home', LANG: 'C', SECRET: 'must-not-pass' },
        run: async (command, args, options) => { invocation = { command, args, options }; return result; },
      });
      assert.deepEqual(await resident.launchdStatus(input), expected);
      assert.deepEqual(invocation, {
        command: 'launchctl', args: ['print', 'gui/501/com.mousecrew.probe'],
        options: { env: { PATH: '/bin', LANG: 'C', HOME: '/tmp/home' }, timeout: 5000 },
      });
    });
  }
});

test('health checks produce all six states and never return or log the bearer key', async t => {
  const dir = directory(t);
  const secret = 'UNIQUE-RESIDENT-KEY-4f92';
  const keyFile = path.join(dir, 'key.txt');
  fs.writeFileSync(keyFile, `${secret}\nnotes that are not part of the key\n`);
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(req.url === '/ok' ? 200 : 503).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const resident = new ResidentServices({ platform: 'darwin', directory: dir, healthTimeoutMs: 1000 });
  const ok = await resident.health(service({ health: { url: `${origin}/ok`, bearerKeyFile: keyFile } }));
  const httpError = await resident.health(service({ health: { url: `${origin}/bad`, bearerKeyFile: keyFile } }));
  const refused = await new ResidentServices({ platform: 'darwin',
    directory: dir,
    fetchImpl: async () => { throw new Error(`connection refused ${secret}`); },
  }).health(service({ health: { url: `${origin}/ok`, bearerKeyFile: keyFile } }));
  const timeout = await new ResidentServices({ platform: 'darwin',
    directory: dir, healthTimeoutMs: 10, fetchImpl: () => new Promise(() => {}),
  }).health(service({ health: { url: `${origin}/ok`, bearerKeyFile: keyFile } }));
  const keyUnreadable = await resident.health(service({
    health: { url: `${origin}/ok`, bearerKeyFile: path.join(dir, 'missing-key') },
  }));
  const emptyKeyFile = path.join(dir, 'empty-key.txt');
  fs.writeFileSync(emptyKeyFile, '\nnotes only\n');
  assert.equal((await resident.health(service({
    health: { url: `${origin}/ok`, bearerKeyFile: emptyKeyFile },
  }))).state, 'key_unreadable');
  const none = await resident.health(service());
  assert.deepEqual([ok.state, httpError.state, refused.state, timeout.state, keyUnreadable.state, none.state],
    ['ok', 'http_error', 'refused', 'timeout', 'key_unreadable', 'none']);
  assert.equal(ok.status, 200);
  assert.equal(httpError.status, 503);
  assert.deepEqual(seen, [`Bearer ${secret}`, `Bearer ${secret}`]);
  assert.equal(JSON.stringify({ ok, httpError, refused, timeout, keyUnreadable, none }).includes(secret), false);
});

test('service status and health checks start together, while stuck checks stop at their own deadlines', async t => {
  const dir = directory(t);
  const keyFile = path.join(dir, 'key.txt');
  fs.writeFileSync(keyFile, 'fixture-key\n');
  writeRegistry(dir, ['a', 'b', 'c'].map(id => service({
    id, launchdLabel: `com.mousecrew.${id}`,
    health: { url: `http://127.0.0.1/${id}`, bearerKeyFile: keyFile },
  })));
  const started = [];
  const commandWaiters = [];
  const fetchWaiters = [];
  const resident = new ResidentServices({ platform: 'darwin',
    directory: dir, uid: 501,
    run: (_command, args) => new Promise(resolve => {
      started.push(`launch:${args[1]}`); commandWaiters.push(resolve);
    }),
    fetchImpl: url => new Promise(resolve => {
      started.push(`health:${url}`); fetchWaiters.push(resolve);
    }),
  });
  const pending = resident.list();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started.length, 6, 'all services and both checks per service start before one finishes');
  for (const resolve of commandWaiters) resolve(running());
  for (const resolve of fetchWaiters) resolve({ status: 200 });
  const listed = await pending;
  assert.deepEqual(listed.services.map(item => [item.launchd.state, item.health.state]), [
    ['running', 'ok'], ['running', 'ok'], ['running', 'ok'],
  ]);

  const bounded = new ResidentServices({ platform: 'darwin',
    directory: dir, uid: 501, launchctlTimeoutMs: 200, healthTimeoutMs: 200,
    run: () => new Promise(() => {}), fetchImpl: () => new Promise(() => {}),
  });
  const began = Date.now();
  const timedOut = await bounded.list();
  // concurrent checks finish near one deadline (~200ms); serial would take
  // ~1200 — the bound stays well below that, but far past load jitter
  assert.ok(Date.now() - began < 500, 'three stuck services share the same deadline instead of waiting serially');
  assert.deepEqual(timedOut.services.map(item => [item.launchd.state, item.health.state]), [
    ['unknown', 'timeout'], ['unknown', 'timeout'], ['unknown', 'timeout'],
  ]);
});

test('health closes unfinished responses and timed-out connections', async t => {
  const dir = directory(t);
  const keyFile = path.join(dir, 'key.txt');
  fs.writeFileSync(keyFile, 'fixture-key\n');
  const sockets = new Set();
  const closed = new Map();
  const server = http.createServer((req, res) => {
    req.socket.seenUrl = req.url;
    closed.set(req.url, new Promise(resolve => {
      (req.url === '/timeout' ? req.socket : res).once('close', resolve);
    }));
    if (req.url === '/timeout') return;
    res.writeHead(req.url === '/ok' ? 200 : 503);
    res.write('partial body');
  });
  server.keepAliveTimeout = 1;   // close sockets instead of pooling them 5s
  server.on('connection', socket => {
    socket.seenUrl = '(no request yet)';
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });

  // 'must answer now' endpoints get a deadline far past any load jitter; the
  // timeout endpoint keeps its own short clock — that server never replies
  const resident = new ResidentServices({ platform: 'darwin', directory: dir, healthTimeoutMs: 5_000 });
  const impatient = new ResidentServices({ platform: 'darwin', directory: dir, healthTimeoutMs: 40 });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const results = [];
  for (const [pathname, active] of [['/ok', resident], ['/bad', resident], ['/timeout', impatient]]) {
    results.push(await active.health(service({
      health: { url: `${origin}${pathname}`, bearerKeyFile: keyFile },
    })));
  }
  assert.deepEqual(results.map(result => result.state), ['ok', 'http_error', 'timeout']);
  await Promise.race([
    Promise.all(closed.values()),
    new Promise((_, reject) => setTimeout(() => reject(new Error('health connection stayed open')), 5_000)),
  ]);
  // the response 'close' may fire before the socket's own 'close' — wait for
  // the set to drain instead of betting on the order
  const socketWait = Date.now();
  while (sockets.size > 0 && Date.now() - socketWait < 5_000) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(sockets.size, 0,
    `lingering: ${[...sockets].map((s) => `${s.seenUrl} destroyed=${s.destroyed}`).join(', ')}`);
});

test('log reads return only the registered file tails, missing files, and truncation truthfully', t => {
  const dir = directory(t);
  const first = path.join(dir, 'out.log');
  const missing = path.join(dir, 'missing.log');
  fs.writeFileSync(first, 'zero\none\ntwo\n三\n');
  writeRegistry(dir, [service({ logs: [first, missing] })]);
  const response = new ResidentServices({ platform: 'darwin', directory: dir }).logs('probe', 2);
  assert.deepEqual(response, {
    id: 'probe',
    files: [
      { path: first, exists: true, lines: ['two', '三'], truncated: true },
      { path: missing, exists: false, lines: [], truncated: false },
    ],
  });
});

test('restart uses only kickstart, confirms pid or runs changes, and records no secret material', async t => {
  const dir = directory(t);
  writeRegistry(dir, [service()]);
  const invocations = [];
  const kickstartTimeouts = [];
  const logs = [];
  const states = [running(100, 1), running(200, 2)];
  const resident = new ResidentServices({ platform: 'darwin',
    directory: dir, uid: 501,
    logbook: { append(entry) { logs.push(entry); } },
    run: async (command, args, options) => {
      invocations.push([command, ...args]);
      if (args[0] === 'kickstart') kickstartTimeouts.push(options.timeout);
      return args[0] === 'print' ? states.shift() : commandResult();
    },
  });
  assert.deepEqual(await resident.restart('probe'), {
    ok: true, before: { pid: 100, runs: 1 }, after: { pid: 200, runs: 2 }, confirmed: true,
  });
  assert.deepEqual(invocations, [
    ['launchctl', 'print', 'gui/501/com.mousecrew.probe'],
    ['launchctl', 'kickstart', '-k', 'gui/501/com.mousecrew.probe'],
    ['launchctl', 'print', 'gui/501/com.mousecrew.probe'],
  ]);
  assert.deepEqual(kickstartTimeouts, [20000]);
  assert.match(logs[0].text, /restart probe confirmed=true pid=100->200 runs=1->2/);
  assert.equal(/bootstrap|\bload\b|plist/.test(JSON.stringify(invocations)), false);
});

test('restart reports an unchanged service after the wait and rejects unloaded or unknown ids', async t => {
  const dir = directory(t);
  writeRegistry(dir, [service()]);
  let prints = 0;
  const unchanged = new ResidentServices({ platform: 'darwin',
    directory: dir, uid: 501, restartWaitMs: 25, restartPollMs: 5,
    logbook: { append() {} },
    run: async (_command, args) => {
      if (args[0] === 'print') prints += 1;
      return args[0] === 'print' ? running(100, 1) : commandResult();
    },
  });
  assert.deepEqual(await unchanged.restart('probe'), {
    ok: true, before: { pid: 100, runs: 1 }, after: { pid: 100, runs: 1 }, confirmed: false,
  });
  assert.ok(prints > 2);

  let unknownPrints = 0;
  const unknownBefore = new ResidentServices({ platform: 'darwin',
    directory: dir, uid: 501, restartWaitMs: 20, restartPollMs: 5,
    logbook: { append() {} },
    run: async (_command, args) => {
      if (args[0] !== 'print') return commandResult();
      unknownPrints += 1;
      return unknownPrints === 1 ? commandResult({ timedOut: true }) : running(100, 1);
    },
  });
  assert.deepEqual(await unknownBefore.restart('probe'), {
    ok: true, before: { pid: null, runs: null }, after: { pid: 100, runs: 1 }, confirmed: false,
  });
  assert.ok(unknownPrints > 2);

  let stoppedPrints = 0;
  const startsFromStopped = new ResidentServices({ platform: 'darwin',
    directory: dir, uid: 501,
    logbook: { append() {} },
    run: async (_command, args) => {
      if (args[0] !== 'print') return commandResult();
      stoppedPrints += 1;
      if (stoppedPrints === 1) {
        return commandResult({ stdout: '\tstate = spawn scheduled\n\truns = 1\n\tlast exit code = 1\n' });
      }
      return running(100, 2);
    },
  });
  assert.deepEqual(await startsFromStopped.restart('probe'), {
    ok: true, before: { pid: null, runs: 1 }, after: { pid: 100, runs: 2 }, confirmed: true,
  });

  const invocations = [];
  const unloaded = new ResidentServices({ platform: 'darwin',
    directory: dir, uid: 501,
    run: async (command, args) => {
      invocations.push([command, ...args]);
      return commandResult({ status: 113, stderr: 'Could not find service "probe"' });
    },
  });
  await assert.rejects(unloaded.restart('probe'), error => error.statusCode === 409 && error.code === 'not_loaded');
  assert.equal(invocations.some(args => args.includes('kickstart')), false);
  await assert.rejects(
    new ResidentServices({ platform: 'darwin', directory: dir, uid: null }).restart('probe'),
    error => error.statusCode === 409 && error.code === 'unsupported',
  );
  await assert.rejects(unloaded.restart('unknown'), error => error.statusCode === 404 && error.code === 'not_found');
});

test('restart failures are logged once without command output', async t => {
  const dir = directory(t);
  writeRegistry(dir, [service()]);
  const secret = 'SECRET-COMMAND-OUTPUT';
  for (const [name, failed] of [
    ['exit', commandResult({ status: 1, stderr: secret })],
    ['timeout', commandResult({ status: null, timedOut: true, stderr: secret })],
  ]) {
    await t.test(name, async () => {
      const logs = [];
      const resident = new ResidentServices({ platform: 'darwin',
        directory: dir, uid: 501,
        logbook: { append(entry) { logs.push(entry); } },
        run: async (_command, args) => (args[0] === 'print' ? running(100, 1) : failed),
      });
      await assert.rejects(resident.restart('probe'), error => (
        error.statusCode === 502 && error.code === 'restart_failed'
      ));
      assert.equal(logs.length, 1);
      assert.match(logs[0].text, /restart probe result=restart_failed pid=100->- runs=1->-/);
      assert.equal(JSON.stringify(logs).includes(secret), false);
    });
  }
});

// 下面几条假的查询结果是照 Windows 测试机上真读回来的原样抄的（同一份脚本、同一条任务），
// 不是照着样子编的。
const WINDOWS_PAYLOAD = {
  running: '{"ok":true,"owner":"self","state":4,"enabled":true,"lastRunTime":"2026-11-14 08:13:54","lastTaskResult":"0x00041301","pids":[19416]}',
  stopped: '{"ok":true,"owner":"self","state":3,"enabled":true,"lastRunTime":"2026-11-14 08:08:31","lastTaskResult":"0x00041306","pids":[]}',
  disabled: '{"ok":true,"owner":"self","state":1,"enabled":false,"lastRunTime":"2026-11-14 08:13:54","lastTaskResult":"0x00041306","pids":[]}',
  missing: '{"ok":false,"hresult":"0x80070002","message":"The system cannot find the file specified. (Exception from HRESULT: 0x80070002)"}',
  badName: '{"ok":false,"hresult":"0x8007007b","message":"The filename, directory name, or volume label syntax is incorrect. (Exception from HRESULT: 0x8007007B)"}',
};

const WINDOWS_ENV = {
  PATH: 'C:\\Windows\\system32', SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\system32\\cmd.exe',
  PATHEXT: '.EXE', HOME: 'C:\\Users\\sample', TMPDIR: 'C:\\Users\\sample\\Temp',
  MOUSECREW_APP_TOKEN: 'must-not-pass', SECRET: 'must-not-pass',
};
const WINDOWS_CHILD_ENV = {
  PATH: WINDOWS_ENV.PATH, SystemRoot: WINDOWS_ENV.SystemRoot, ComSpec: WINDOWS_ENV.ComSpec,
  PATHEXT: WINDOWS_ENV.PATHEXT, HOME: WINDOWS_ENV.HOME, TMPDIR: WINDOWS_ENV.TMPDIR,
};

function windowsService(overrides = {}) {
  return { id: 'demo', name: '演示服务', scheduledTask: '\\mousecrew-w9c\\demo', logs: [], ...overrides };
}

function windowsRun({ payloads = [], commands = [] } = {}) {
  const calls = [];
  const remaining = [...payloads];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === 'powershell.exe') {
      const stdout = remaining.length > 1 ? remaining.shift() : remaining[0] ?? '';
      return commandResult({ stdout });
    }
    return commands.length ? commands.shift() : commandResult();
  };
  return { run, calls };
}

test('windows statuses are read from the scheduler codes, not from the system language', async t => {
  const dir = directory(t);
  const cases = [
    ['running', WINDOWS_PAYLOAD.running, { state: 'running', pid: 19416, lastRunTime: '2026-11-14 08:13:54', lastResult: '0x00041301', raw: null }],
    ['stopped', WINDOWS_PAYLOAD.stopped, { state: 'not_running', pid: null, lastRunTime: '2026-11-14 08:08:31', lastResult: '0x00041306', raw: null }],
    ['disabled', WINDOWS_PAYLOAD.disabled, { state: 'disabled', pid: null, lastRunTime: '2026-11-14 08:13:54', lastResult: '0x00041306', raw: null }],
    ['missing', WINDOWS_PAYLOAD.missing, { state: 'not_found', pid: null, lastRunTime: null, lastResult: null, raw: null }],
    ['disabled while still running', '{"ok":true,"owner":"self","state":4,"enabled":false,"lastRunTime":"2026-11-14 08:13:54","lastTaskResult":"0x00041301","pids":[19416]}',
      { state: 'disabled', pid: 19416, lastRunTime: '2026-11-14 08:13:54', lastResult: '0x00041301', raw: null }],
  ];
  for (const [name, payload, expected] of cases) {
    await t.test(name, async () => {
      writeRegistry(dir, [windowsService()]);
      const scripted = windowsRun({ payloads: [payload] });
      const listed = await new ResidentServices({ directory: dir, platform: 'win32', env: WINDOWS_ENV, run: scripted.run }).list();
      assert.equal(listed.platform, 'win32');
      assert.deepEqual(listed.services[0].scheduledTask, expected);
      assert.equal('launchd' in listed.services[0], false);
      assert.equal(scripted.calls[0].command, 'powershell.exe');
      assert.deepEqual(scripted.calls[0].args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
      assert.deepEqual(scripted.calls[0].options.env, { ...WINDOWS_CHILD_ENV, MOUSECREW_RESIDENT_FOLDER: '\\mousecrew-w9c', MOUSECREW_RESIDENT_TASK: 'demo' });
    });
  }
});

test('windows unknown states keep the scheduler wording, and a machine without the query reports unsupported', async t => {
  const dir = directory(t);
  writeRegistry(dir, [windowsService()]);
  const timeout = await new ResidentServices({
    directory: dir, platform: 'win32', launchctlTimeoutMs: 20,
    run: () => new Promise(() => {}),
  }).list();
  assert.equal(timeout.services[0].scheduledTask.state, 'unknown');
  assert.equal(timeout.services[0].scheduledTask.raw, '查询超时');

  const garbled = await new ResidentServices({
    directory: dir, platform: 'win32', run: windowsRun({ payloads: ['not json at all'] }).run,
  }).list();
  assert.equal(garbled.services[0].scheduledTask.state, 'unknown');
  assert.equal(garbled.services[0].scheduledTask.raw, 'not json at all');

  const noPowerShell = await new ResidentServices({
    directory: dir, platform: 'win32',
    run: async () => commandResult({ status: null, error: Object.assign(new Error('missing'), { code: 'ENOENT' }) }),
  }).list();
  assert.equal(noPowerShell.services[0].scheduledTask.state, 'unsupported');
});

test('windows restart ends a running task, starts a fresh one, and confirms or reports what it saw', async t => {
  const dir = directory(t);
  writeRegistry(dir, [windowsService()]);
  const logs = [];
  const confirmed = windowsRun({
    payloads: [WINDOWS_PAYLOAD.running, '{"ok":true,"owner":"self","state":4,"enabled":true,"lastRunTime":"2026-11-14 08:09:02","lastTaskResult":"0x00041301","pids":[19888]}'],
  });
  const resident = new ResidentServices({
    directory: dir, platform: 'win32', logbook: { append(entry) { logs.push(entry); } }, run: confirmed.run,
  });
  assert.deepEqual(await resident.restart('demo'), {
    ok: true,
    before: { pid: 19416, lastRunTime: '2026-11-14 08:13:54' },
    after: { pid: 19888, lastRunTime: '2026-11-14 08:09:02' },
    confirmed: true,
  });
  assert.deepEqual(confirmed.calls.filter(call => call.command === 'schtasks.exe').map(call => call.args.slice(0, 3)), [
    ['/End', '/TN', '\\mousecrew-w9c\\demo'],
    ['/Run', '/TN', '\\mousecrew-w9c\\demo'],
  ]);
  assert.match(logs[0].text, /restart demo confirmed=true baseline=running pid=19416->19888/);

  const stopped = windowsRun({ payloads: [WINDOWS_PAYLOAD.stopped, WINDOWS_PAYLOAD.running] });
  assert.equal((await new ResidentServices({
    directory: dir, platform: 'win32', logbook: { append() {} }, run: stopped.run,
  }).restart('demo')).confirmed, true);
  assert.deepEqual(stopped.calls.filter(call => call.command === 'schtasks.exe').map(call => call.args[0]), ['/Run'],
    'a task that is not running is started without End');

  const unchangedLogs = [];
  const unchanged = windowsRun({ payloads: [WINDOWS_PAYLOAD.running] });
  const sameTask = new ResidentServices({
    directory: dir, platform: 'win32', restartWaitMs: 120, restartPollMs: 10,
    logbook: { append(entry) { unchangedLogs.push(entry); } }, run: unchanged.run,
  });
  assert.deepEqual(await sameTask.restart('demo'), {
    ok: true,
    before: { pid: 19416, lastRunTime: '2026-11-14 08:13:54' },
    after: { pid: 19416, lastRunTime: '2026-11-14 08:13:54' },
    confirmed: false,
  });
  assert.ok(unchanged.calls.filter(call => call.command === 'powershell.exe').length >= 2,
    'it polls again before reporting that nothing changed');
  assert.match(unchangedLogs[0].text, /restart demo confirmed=false baseline=running pid=19416->19416/);
});

test('windows restart refuses a missing or disabled task and a task it cannot start, without inventing state', async t => {
  const dir = directory(t);
  writeRegistry(dir, [windowsService()]);
  for (const [name, payload, code] of [
    ['missing', WINDOWS_PAYLOAD.missing, 'not_found'],
    ['disabled', WINDOWS_PAYLOAD.disabled, 'disabled'],
  ]) {
    await t.test(name, async () => {
      const logs = [];
      const state = windowsRun({ payloads: [payload] });
      const resident = new ResidentServices({
        directory: dir, platform: 'win32', logbook: { append(entry) { logs.push(entry); } }, run: state.run,
      });
      await assert.rejects(resident.restart('demo'), error => error.statusCode === 409 && error.code === code);
      assert.equal(state.calls.some(call => call.command === 'schtasks.exe'), false);
      assert.match(logs[0].text, new RegExp(`restart demo result=${code}`));
    });
  }

  await t.test('start fails', async () => {
    const logs = [];
    const failing = windowsRun({ payloads: [WINDOWS_PAYLOAD.stopped], commands: [commandResult({ status: 1 })] });
    const resident = new ResidentServices({
      directory: dir, platform: 'win32', logbook: { append(entry) { logs.push(entry); } }, run: failing.run,
    });
    await assert.rejects(resident.restart('demo'), error => error.statusCode === 502 && error.code === 'restart_failed');
    assert.match(logs[0].text, /restart demo result=restart_failed baseline=not_running pid=-->-/);
  });

  await t.test('no windows task name', async () => {
    writeRegistry(dir, [windowsService({ scheduledTask: undefined, launchdLabel: 'com.mousecrew.demo' })]);
    const listed = await new ResidentServices({
      directory: dir, platform: 'win32', run: () => { throw new Error('must not query'); },
    }).list();
    assert.equal(listed.services[0].scheduledTask.state, 'other_platform');
    await assert.rejects(new ResidentServices({ directory: dir, platform: 'win32' }).restart('demo'),
      error => error.statusCode === 409 && error.code === 'other_platform');
  });
});

test('windows restart asks for nothing when the first query reads no state', async t => {
  const dir = directory(t);
  writeRegistry(dir, [windowsService()]);
  const logs = [];
  const calls = [];
  // 首次查询超时时任务可能其实在跑：/Run 对 IgnoreNew 的已运行任务回成功但不换实例，读不出状态就什么都不能发。
  const run = async (command, args) => {
    calls.push({ command, args });
    if (command === 'powershell.exe') return commandResult({ status: null, timedOut: true });
    return commandResult();
  };
  const resident = new ResidentServices({
    directory: dir, platform: 'win32', restartWaitMs: 120, restartPollMs: 10,
    logbook: { append(entry) { logs.push(entry); } }, run,
  });
  await assert.rejects(resident.restart('demo'), error => error.statusCode === 409 && error.code === 'unknown');
  assert.equal(calls.some(call => call.command === 'schtasks.exe'), false,
    'a state it never read must not end or run anything');
  assert.match(logs[0].text, /restart demo result=unknown/);
});

test('windows only reads and restarts the task that belongs to the current user', async t => {
  const dir = directory(t);
  writeRegistry(dir, [windowsService()]);
  const otherPayload = '{"ok":true,"owner":"other","state":4,"enabled":true,"lastRunTime":"2026-11-14 08:13:54","lastTaskResult":"0x00041301","pids":[19416]}';
  const listed = await new ResidentServices({ directory: dir, platform: 'win32', run: windowsRun({ payloads: [otherPayload] }).run }).list();
  assert.deepEqual(listed.services[0].scheduledTask, {
    state: 'not_current_user', pid: 19416, lastRunTime: '2026-11-14 08:13:54', lastResult: '0x00041301', raw: null,
  });
  const otherRun = windowsRun({ payloads: [otherPayload] });
  await assert.rejects(new ResidentServices({ directory: dir, platform: 'win32', run: otherRun.run }).restart('demo'),
    error => error.statusCode === 409 && error.code === 'not_current_user');
  assert.equal(otherRun.calls.some(call => call.command === 'schtasks.exe'), false, 'another user\'s task is never ended or run');

  const ownerless = '{"ok":true,"owner":"unknown","state":3,"enabled":true,"lastRunTime":"2026-11-14 08:08:31","lastTaskResult":"0x00041306","pids":[]}';
  const unknown = await new ResidentServices({ directory: dir, platform: 'win32', run: windowsRun({ payloads: [ownerless] }).run }).list();
  assert.equal(unknown.services[0].scheduledTask.state, 'owner_unknown');
  const unknownRun = windowsRun({ payloads: [ownerless] });
  await assert.rejects(new ResidentServices({ directory: dir, platform: 'win32', run: unknownRun.run }).restart('demo'),
    error => error.statusCode === 409 && error.code === 'owner_unknown');
  assert.equal(unknownRun.calls.some(call => call.command === 'schtasks.exe'), false);
});

test('the registered task name is data for the scheduler and never becomes a command', async t => {
  const dir = directory(t);
  const name = 'evil";calc;"$(whoami);&|';
  writeRegistry(dir, [windowsService({ scheduledTask: `\\mousecrew-w9c\\${name}` })]);
  const scripted = windowsRun({ payloads: [WINDOWS_PAYLOAD.badName] });
  const listed = await new ResidentServices({ directory: dir, platform: 'win32', env: WINDOWS_ENV, run: scripted.run }).list();
  assert.equal(listed.services[0].scheduledTask.state, 'not_found');
  const [call] = scripted.calls;
  assert.equal(call.args.some(arg => arg.includes(name)), false);
  assert.deepEqual(call.options.env, { ...WINDOWS_CHILD_ENV, MOUSECREW_RESIDENT_FOLDER: '\\mousecrew-w9c', MOUSECREW_RESIDENT_TASK: name });
  const script = Buffer.from(call.args.at(-1), 'base64').toString('utf16le');
  assert.equal(script.includes('whoami'), false);
  assert.equal(script.includes(name), false);
});

test('a backend on linux, and a mac entry that only names a windows task, say this machine has no such resident service', async t => {
  const dir = directory(t);
  writeRegistry(dir, [service({ launchdLabel: undefined, scheduledTask: '\\mousecrew-w9c\\demo' })]);
  const mac = await new ResidentServices({ directory: dir, platform: 'darwin', uid: 501, run: async () => running() }).list();
  assert.equal(mac.services[0].launchd.state, 'other_platform');
  assert.equal('scheduledTask' in mac.services[0], false);

  const linux = await new ResidentServices({
    directory: dir, platform: 'linux', uid: 501,
    run: () => { throw new Error('this version must not ask launchctl on linux'); },
  }).list();
  assert.equal(linux.platform, 'linux');
  assert.equal(linux.services[0].launchd.state, 'unsupported');
  await assert.rejects(new ResidentServices({ directory: dir, platform: 'linux' }).restart('probe'),
    error => error.statusCode === 409 && error.code === 'unsupported');
});

