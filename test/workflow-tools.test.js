const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { shellQuote } = require('./shell-quote');
const { execFile, spawnSync } = require('node:child_process');
const {
  skip: SHELL_SKIP, bash: SHELL_BASH, shellPath, hostPathEntries, toShellPath, spawnSyncInShell, execFileInShell,
} = require('./agent-shell');
const { absolute: SYSTEM_PYTHON, skip: PYTHON_SKIP } = require('./system-python');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const { assertOnPosix } = require('./posix-only');

const ROOT = path.resolve(__dirname, '..');
const LAUNCHER = path.join(ROOT, 'bin', 'mousecrew-tool');
const TOOLS = path.join(ROOT, 'kit', 'tools');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-tools-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'kit'), { recursive: true });
  fs.copyFileSync(LAUNCHER, path.join(root, 'bin', 'mousecrew-tool'));
  fs.chmodSync(path.join(root, 'bin', 'mousecrew-tool'), 0o755);
  fs.cpSync(TOOLS, path.join(root, 'kit', 'tools'), { recursive: true });
  return {
    root,
    bin: path.join(root, 'bin'),
    launcher: path.join(root, 'bin', 'mousecrew-tool'),
    tools: path.join(root, 'kit', 'tools'),
  };
}

// Windows 上没有 /usr/bin:/bin：小机那边 PATH 上要有 Python 和 git，就是宿主 PATH。
function defaultPath(layout) {
  if (process.platform !== 'win32') return `${layout.bin}:/usr/bin:/bin`;
  return shellPath(layout.bin, ...hostPathEntries());
}

function toolEnv(layout, extra = {}, pathValue = defaultPath(layout)) {
  return { PATH: pathValue, LANG: 'en_US.UTF-8', ...extra };
}

function runSync(layout, args, extra = {}, options = {}) {
  return spawnSyncInShell(options.absolute ? layout.launcher : 'mousecrew-tool', args, {
    encoding: 'utf8',
    timeout: options.timeout || 20_000,
    env: toolEnv(layout, extra, options.pathValue),
  });
}

function run(layout, args, extra = {}, options = {}) {
  return new Promise((resolve) => {
    execFileInShell(options.absolute ? layout.launcher : 'mousecrew-tool', args, {
      encoding: 'utf8',
      timeout: options.timeout || 20_000,
      env: toolEnv(layout, extra, options.pathValue),
    }, (error, stdout, stderr) => resolve({
      status: error ? (Number.isInteger(error.code) ? error.code : 1) : 0,
      stdout,
      stderr,
      error,
    }));
  });
}

function writeExecutable(file, content) {
  fs.writeFileSync(file, `#!/bin/sh\n${content}`);
  fs.chmodSync(file, 0o755);
}

function tree(directory) {
  const rows = [];
  function walk(current, relative = '') {
    for (const name of fs.readdirSync(current).sort()) {
      const absolute = path.join(current, name);
      const child = path.join(relative, name);
      const stat = fs.lstatSync(absolute);
      rows.push(`${child}:${stat.isDirectory() ? 'd' : 'f'}:${stat.mode & 0o777}`);
      if (stat.isDirectory()) walk(absolute, child);
    }
  }
  walk(directory);
  return rows;
}

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(resolve);
  }));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function listenRaw(t, handler) {
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    handler(socket);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    for (const socket of sockets) socket.destroy();
    server.close(resolve);
  }));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

function assertCleanOutput(result, forbidden = []) {
  const output = result.stdout + result.stderr;
  assert.equal(output.includes('Traceback'), false, output);
  for (const value of forbidden) assert.equal(output.includes(value), false, output);
}

function writeVersionInterpreter(directory, version) {
  const helper = path.join(directory, 'version.py');
  fs.writeFileSync(helper, [
    'import sys as real_sys',
    'import types',
    'fake_sys = types.ModuleType("sys")',
    `fake_sys.version_info = (${version.join(', ')})`,
    'real_sys.modules["sys"] = fake_sys',
    'exec(real_sys.argv[1], {})',
    '',
  ].join('\n'));
  writeExecutable(path.join(directory, 'python3'), [
    'prev= ; code=',
    'for arg in "$@"; do if [ "$prev" = "-c" ]; then code=$arg; fi; prev=$arg; done',
    'if [ -n "$code" ]; then',
    `  exec ${shellQuote(SYSTEM_PYTHON)} ${shellQuote(toShellPath(helper))} "$code"`,
    'fi',
    'exit 99',
    '',
  ].join('\n'));
}

function addApiProbe(layout) {
  fs.writeFileSync(path.join(layout.tools, 'probe.py'), [
    'import json',
    'import os',
    'import sys',
    'from lib.appapi import request_json',
    'try:',
    '    timeout = os.environ.get("PROBE_TIMEOUT")',
    '    if timeout is None:',
    '        value = request_json(os.environ.get("PROBE_PATH", "/probe"))',
    '    else:',
    '        value = request_json(os.environ.get("PROBE_PATH", "/probe"), float(timeout))',
    '    print(json.dumps(value, ensure_ascii=False, sort_keys=True))',
    'except RuntimeError as error:',
    '    print(error, file=sys.stderr)',
    '    sys.exit(1)',
    '',
  ].join('\n'));
}

function waitFor(file, timeout = 10_000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (fs.existsSync(file)) {
        try { return resolve(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch {}
      }
      if (Date.now() - started >= timeout) return reject(new Error(`timed out waiting for ${file}`));
      setTimeout(tick, 25);
    };
    tick();
  });
}

async function realApp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-tools-app-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tokenFile = path.join(dir, 'auth.json');
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: 'server-admin-token' }), { mode: 0o600 });
  const roster = [
    { id: 'window-a', displayName: 'Window A', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'pi-window', displayName: 'Pi Window', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
    { id: 'claude-window', displayName: 'Claude Window', transport: 'terminal', terminal: { adapter: 'none' }, repos: ['server'] },
  ];
  fs.writeFileSync(agentsFile, JSON.stringify({ agents: roster }));
  const agents = roster.map(normalizeAgent);
  const config = {
    host: '127.0.0.1', port: 0,
    dbPath: path.join(dir, 'test.db'),
    archivePath: path.join(dir, 'archive.jsonl'),
    claudeAccountsDir: path.join(dir, 'claude-accounts'),
    projectsDir: path.join(dir, 'projects'),
    projectDiscoveryFile: path.join(dir, 'project-discovery.json'),
    tokenFile, nudge: { enabled: false }, delivery: {}, contextWatch: { enabled: false },
    notify: { type: 'none' }, remoteBridge: { enabled: false }, workspaces: [],
    homeBridge: { privateUrl: 'http://127.0.0.1:1' },
  };
  const ctx = build({ config, agents, roster, agentsFile });
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    ctx.meetings.detach();
    ctx.projectDocuments.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.lifetick.stop();
    ctx.threadWatcher.stop();
    ctx.manager.destroyAll();
    ctx.logbook.close();
    await ctx.store.close();
    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { ctx, base: `http://127.0.0.1:${server.address().port}`, dir };
}

test('launcher lists tools, forwards arguments, and rejects names outside the tool root before Python', (t) => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  assertOnPosix(() => assert.equal(fs.statSync(LAUNCHER).mode & 0o111, 0o111, 'the checked-in launcher is executable'));
  const layout = fixture(t);
  fs.writeFileSync(path.join(layout.tools, 'echoargs.py'), 'import json, sys\nprint(json.dumps(sys.argv[1:]))\n');
  fs.writeFileSync(path.join(layout.tools, 'streams.py'), [
    'import sys',
    'print("stdout-proof")',
    'print("stderr-proof", file=sys.stderr)',
    'sys.exit(7)',
    '',
  ].join('\n'));
  const listed = runSync(layout, []);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /用法：mousecrew-tool/);
  assert.match(listed.stdout, /selfcheck/);
  assert.match(listed.stdout, /echoargs/);

  const forwarded = runSync(layout, ['echoargs', 'two words', '"quoted"']);
  assert.equal(forwarded.status, 0, forwarded.stderr);
  assert.deepEqual(JSON.parse(forwarded.stdout), ['two words', '"quoted"']);
  const streams = runSync(layout, ['streams']);
  assert.equal(streams.status, 7);
  assert.equal(streams.stdout, 'stdout-proof\n');
  assert.equal(streams.stderr, 'stderr-proof\n');

  const marker = path.join(layout.root, 'python-ran');
  fs.writeFileSync(path.join(layout.root, 'kit', 'x.py'), `open(${JSON.stringify(marker)}, "w").write("outside tool ran")\n`);
  writeExecutable(path.join(layout.bin, 'python3'), `echo ran > ${shellQuote(marker)}\nexit 0\n`);
  for (const name of ['missing', '../x', '..\\x', 'lib/appapi', 'appapi', 'lib', 'selfcheck.py', '*', '-h', '']) {
    const result = runSync(layout, [name], {}, { pathValue: layout.bin, absolute: true });
    assert.equal(result.status, 2, `${name}: ${result.stderr}`);
    assert.match(result.stderr, /没有工具/);
    assert.match(result.stderr, /可用工具/);
    assert.match(result.stderr, /selfcheck/);
  }
  assert.equal(fs.existsSync(marker), false, 'unknown tools never probe Python or run files outside the tool root');
});

test('launcher explains missing and broken Python without external PATH helpers', (t) => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const layout = fixture(t);
  const empty = path.join(layout.root, 'empty-path');
  fs.mkdirSync(empty);
  const noPython = runSync(layout, ['selfcheck'], {}, { pathValue: empty, absolute: true });
  assert.equal(noPython.status, 127);
  assert.match(noPython.stderr, /没有找到 python3 或 python/);
  assert.match(noPython.stderr, /xcode-select --install/);
  assert.match(noPython.stderr, /python\.org/);
  assert.match(noPython.stderr, /系统包管理器/);
  const noArgs = runSync(layout, [], {}, { pathValue: empty, absolute: true });
  assert.equal(noArgs.status, 0);
  assert.match(noArgs.stdout, /selfcheck/);
  assert.match(noArgs.stderr, /没有找到 python3 或 python/);

  const broken = path.join(layout.root, 'broken-path');
  fs.mkdirSync(broken);
  writeExecutable(path.join(broken, 'python3'), 'exit 1\n');
  const brokenResult = runSync(layout, ['selfcheck'], {}, { pathValue: broken, absolute: true });
  assert.equal(brokenResult.status, 127);
  assert.match(brokenResult.stderr, /找到了 Python，但它跑不起来/);
  const brokenList = runSync(layout, [], {}, { pathValue: broken, absolute: true });
  assert.equal(brokenList.status, 0);
  assert.match(brokenList.stderr, /找到了 Python，但它跑不起来/);

});

test('launcher --check-python answers one line and the right exit code without running a tool', (t) => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const layout = fixture(t);
  const marker = path.join(layout.root, 'tool-ran');
  const answers = {
    ok: '  *" -E -B -c "*) echo 3.9.6; exit 0 ;;',
    old: '  *" -E -B -c "*) echo 3.8.10; exit 42 ;;',
    broken: '  *" -E -B -c "*) exit 1 ;;',
  };
  for (const [state, probe] of Object.entries(answers)) {
    const dir = path.join(layout.root, `${state}-path`);
    fs.mkdirSync(dir);
    writeExecutable(path.join(dir, 'python3'), [
      'case " $* " in',
      probe,
      `  *) echo ran > ${shellQuote(marker)}; exit 0 ;;`,
      'esac',
      '',
    ].join('\n'));
    const result = runSync(layout, ['--check-python'], {}, { pathValue: dir, absolute: true });
    assert.equal(result.status, state === 'ok' ? 0 : 1, result.stderr);
    assert.match(result.stdout, state === 'ok' || state === 'old'
      ? new RegExp(`^${state} \\d+\\.\\d+\\.\\d+\\n$`)
      : new RegExp(`^${state}\\n$`));
    assert.equal(fs.existsSync(marker), false, `${state}: --check-python must not run a tool`);
  }
  const empty = path.join(layout.root, 'empty-path');
  fs.mkdirSync(empty);
  const missing = runSync(layout, ['--check-python'], {}, { pathValue: empty, absolute: true });
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, 'missing\n');
  assert.equal(missing.stderr, '');
});

test('macOS without command line tools never runs /usr/bin/python3', (t) => {
  if (process.platform !== 'darwin') return t.skip('这条问的是 macOS 的 /usr/bin/python3');
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const layout = fixture(t);
  const dir = path.join(layout.root, 'clt-path');
  fs.mkdirSync(dir);
  const pathValue = `${dir}:/usr/bin:/bin`;
  writeExecutable(path.join(dir, 'xcode-select'), 'exit 2\n');
  const missing = runSync(layout, ['--check-python'], {}, { pathValue, absolute: true });
  assert.equal(missing.status, 1, missing.stderr);
  assert.equal(missing.stdout, 'missing\n');
  writeExecutable(path.join(dir, 'xcode-select'), 'exit 0\n');
  const ok = runSync(layout, ['--check-python'], {}, { pathValue, absolute: true });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^ok \d+\.\d+\.\d+\n$/);
});

test('launcher rejects Python 3.8 through its real version probe expression', (t) => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const layout = fixture(t);
  const old = path.join(layout.root, 'old-path');
  fs.mkdirSync(old);
  writeVersionInterpreter(old, [3, 8, 10]);
  const oldResult = runSync(layout, ['selfcheck'], {}, { pathValue: old, absolute: true });
  assert.equal(oldResult.status, 127);
  assert.match(oldResult.stderr, /当前版本是 3\.8\.10/);
  const oldList = runSync(layout, [], {}, { pathValue: old, absolute: true });
  assert.equal(oldList.status, 0);
  assert.match(oldList.stderr, /当前版本是 3\.8\.10/);
});

test('launcher falls back from broken python3 to a working python interpreter', (t) => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const layout = fixture(t);
  const fallback = path.join(layout.root, 'fallback-path');
  fs.mkdirSync(fallback);
  writeExecutable(path.join(fallback, 'python3'), 'exit 1\n');
  writeExecutable(path.join(fallback, 'python'), `exec ${shellQuote(SYSTEM_PYTHON)} "$@"\n`);
  const fallbackResult = runSync(layout, ['selfcheck', '--help'], {}, { pathValue: fallback, absolute: true });
  assert.equal(fallbackResult.status, 0, fallbackResult.stderr);
  assert.match(fallbackResult.stdout, /usage: mousecrew-tool selfcheck/);
});

test('launcher uses py -3 when python3 and python cannot run, with the same version gate and arguments', (t) => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const layout = fixture(t);
  const dir = path.join(layout.root, 'py-path');
  fs.mkdirSync(dir);
  writeExecutable(path.join(dir, 'python3'), 'exit 1\n');
  writeExecutable(path.join(dir, 'python'), 'exit 1\n');
  writeExecutable(path.join(dir, 'py'), [
    '[ "$1" = -3 ] && [ "$2" = -E ] && [ "$3" = -B ] || exit 98',
    'if [ "$4" != -c ]; then [ "$4" = -X ] && [ "$5" = utf8 ] || exit 98; fi',
    'shift',
    `exec ${shellQuote(SYSTEM_PYTHON)} "$@"`,
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(layout.tools, 'echoargs.py'), 'import json, sys\nprint(json.dumps(sys.argv[1:]))\n');
  const result = runSync(layout, ['echoargs', 'two words', '"quoted"'], {}, { pathValue: dir, absolute: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['two words', '"quoted"']);

  writeExecutable(path.join(dir, 'py'), '[ "$1" = -3 ] || exit 98\necho 3.8.10\nexit 42\n');
  const old = runSync(layout, ['selfcheck'], {}, { pathValue: dir, absolute: true });
  assert.equal(old.status, 127);
  assert.match(old.stderr, /当前版本是 3\.8\.10/);
});

test('launcher prevents Python manager auto-install during probes and execution', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX fake interpreters; Windows uses an isolated real launcher');
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const layout = fixture(t);
  const dir = path.join(layout.root, 'manager-path');
  const marker = path.join(layout.root, 'install-started');
  fs.mkdirSync(dir);
  const blocked = [
    `if [ "${'${PYTHON_MANAGER_AUTOMATIC_INSTALL-}'}" != 0 ]; then echo started > ${shellQuote(marker)}; /bin/sleep 10; fi`,
    'exit 1',
    '',
  ].join('\n');
  for (const name of ['python3', 'python', 'py']) writeExecutable(path.join(dir, name), blocked);
  const missing = runSync(layout, ['selfcheck'], {}, { pathValue: dir, absolute: true, timeout: 4000 });
  assert.equal(missing.status, 127, missing.stderr);
  assert.match(missing.stderr, /需要 Python 3\.9/);
  assert.equal(fs.existsSync(marker), false, 'automatic install started');

  writeExecutable(path.join(dir, 'py'), [
    `if [ "${'${PYTHON_MANAGER_AUTOMATIC_INSTALL-}'}" != 0 ]; then echo started > ${shellQuote(marker)}; exit 99; fi`,
    'if [ "$4" = -c ]; then echo 3.14.3; exit 0; fi',
    'echo execution-protected',
    '',
  ].join('\n'));
  const selected = runSync(layout, ['selfcheck'], {}, { pathValue: dir, absolute: true, timeout: 4000 });
  assert.equal(selected.status, 0, selected.stderr);
  assert.match(selected.stdout, /execution-protected/);
  assert.equal(fs.existsSync(marker), false, 'automatic install started during execution');
});

test('launcher uses Windows py from Git Bash with only WindowsApps and Windows on PATH', (t) => {
  if (process.platform !== 'win32') return t.skip('requires Windows Git Bash and the Windows Python launcher');
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  const windows = process.env.SystemRoot;
  const apps = hostPathEntries().find(entry => /[\\/]Microsoft[\\/]WindowsApps[\\/]*$/i.test(entry));
  if (!windows || !apps) return t.skip('当前环境缺少 Windows 目录或 WindowsApps PATH，无法探测已安装的 Python');
  const restrictedPath = [apps, windows].join(path.delimiter);
  const extra = { OS: 'Windows_NT', PYTHON_MANAGER_AUTOMATIC_INSTALL: '0' };
  for (const name of ['SystemRoot', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOME', 'TEMP', 'TMP']) {
    if (process.env[name]) extra[name] = process.env[name];
  }
  const probe = spawnSyncInShell('py', ['-3', '-E', '-B', '-c', 'import sys;print(sys.version_info.major)'], {
    env: { PATH: restrictedPath, LANG: 'en_US.UTF-8', ...extra }, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(probe.error, undefined, probe.error?.message);
  if (probe.status !== 0 || probe.stdout.trim() !== '3') {
    return t.skip('禁用自动安装后，当前环境的 py 无法启动已安装的 Python');
  }
  const layout = fixture(t);
  fs.writeFileSync(path.join(layout.tools, 'echoargs.py'), 'import json, sys\nprint(json.dumps(sys.argv[1:]))\n');
  const result = runSync(layout, ['echoargs', 'two words', '"quoted"'], extra, {
    pathValue: restrictedPath, absolute: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['two words', '"quoted"']);
});

test('selfcheck reports every requested line, help is usable, and tools create no App files', (t) => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const layout = fixture(t);
  const cacheEnvironment = { PYTHONPYCACHEPREFIX: path.join(layout.root, 'python-cache') };
  const before = tree(layout.root);
  const help = runSync(layout, ['selfcheck', '--help'], cacheEnvironment);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /usage: mousecrew-tool selfcheck/);
  const result = runSync(layout, ['selfcheck'], cacheEnvironment);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Python: \d+\.\d+\.\d+/);
  assert.match(result.stdout, new RegExp(`工具目录: ${layout.tools.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(result.stdout, /git: 找到/);
  assert.match(result.stdout, /窗口令牌: 没有/);
  assert.match(result.stdout, /App 接口: 不在 App 窗口里/);
  assert.equal(result.stdout.trimEnd().split('\n').length, 5, result.stdout);
  assertCleanOutput(result);
  assert.deepEqual(tree(layout.root), before, 'Python bytecode and tool output never appear beside the App');
});

test('appapi covers every response boundary without redirects, tracebacks, response bodies, or token leaks', { timeout: 60_000 }, async (t) => {
  if (process.platform === 'win32') return t.skip('夹具把令牌写进 %TEMP% 下、mode 0600 在 Windows 上不起作用（ACL 沿用 %TEMP% 的），运行时的私密文件检查正确地拒绝了它，App 读不出令牌；造一个只本人可读的目录归 W1/W12');
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const layout = fixture(t);
  addApiProbe(layout);
  let requests = 0;
  let redirectedRequests = 0;
  let redirectedAuthorization = '';
  const redirected = await listen(t, (req, res) => {
    redirectedRequests += 1;
    redirectedAuthorization = req.headers.authorization || '';
    res.end(JSON.stringify({ id: 'redirect-target' }));
  });
  const { base } = await listen(t, (req, res) => {
    requests += 1;
    if (req.url === '/ok') return void res.end(JSON.stringify({ ok: true, word: 'parsed' }));
    if (req.url === '/401') { res.statusCode = 401; return void res.end('secret response body'); }
    if (req.url === '/403') { res.statusCode = 403; return void res.end('secret response body'); }
    if (req.url === '/404') { res.statusCode = 404; return void res.end('secret response body'); }
    if (req.url === '/500') { res.statusCode = 500; return void res.end('secret response body'); }
    if (req.url === '/text') return void res.end('secret response body');
    if (req.url === '/slow') return;
    if (req.url === '/redirect' || req.url === '/api/windows/self') {
      res.statusCode = 302;
      res.setHeader('Location', `${redirected.base}/stolen`);
      return void res.end();
    }
    res.statusCode = 418;
    res.end('secret response body');
  });
  const token = 'invented-token-that-must-never-print';
  const ok = await run(layout, ['probe'], {
    MOUSECREW_URL: base, MOUSECREW_TOKEN: token, PROBE_PATH: '/ok',
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), { ok: true, word: 'parsed' });
  assertCleanOutput(ok, [token]);

  const beforeMissing = requests;
  const missingCases = [
    [{ MOUSECREW_TOKEN: token }, /缺少 MOUSECREW_URL/],
    [{ MOUSECREW_URL: base }, /缺少 MOUSECREW_TOKEN/],
    [{}, /缺少 MOUSECREW_URL、MOUSECREW_TOKEN/],
  ];
  for (const [environment, message] of missingCases) {
    const result = await run(layout, ['probe'], environment);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assertCleanOutput(result, [token, 'secret response body']);
  }
  assert.equal(requests, beforeMissing, 'missing context sends no request');

  const cases = [
    ['/401', /App 不认这个令牌/],
    ['/403', /App 不认这个令牌/],
    ['/404', /没有这个东西：\/404/],
    ['/500', /状态码 500/],
    ['/text', /状态码 200，但不是 JSON/],
  ];
  for (const [probePath, message] of cases) {
    const result = await run(layout, ['probe'], {
      MOUSECREW_URL: base, MOUSECREW_TOKEN: token, PROBE_PATH: probePath,
    });
    assert.equal(result.status, 1, `${probePath}: ${result.stderr}`);
    assert.match(result.stderr, message);
    assertCleanOutput(result, [token, 'secret response body']);
  }

  const timed = await run(layout, ['probe'], {
    MOUSECREW_URL: base, MOUSECREW_TOKEN: token, PROBE_PATH: '/slow', PROBE_TIMEOUT: '0.05',
  });
  assert.equal(timed.status, 1);
  assert.match(timed.stderr, /0\.05 秒没有回/);
  assertCleanOutput(timed, [token, 'secret response body']);

  for (const invalidToken of [`${token}\nsecond-line`, `${token}-雪`]) {
    const invalidHeader = await run(layout, ['probe'], {
      MOUSECREW_URL: base, MOUSECREW_TOKEN: invalidToken, PROBE_PATH: '/ok',
    });
    assert.equal(invalidHeader.status, 1, invalidHeader.stderr);
    assert.match(invalidHeader.stderr, /App 请求参数无效/);
    assertCleanOutput(invalidHeader, [token, invalidToken, 'secret response body']);
  }

  for (const invalidUrl of ['http://[::1', 'http://bad host']) {
    const invalid = await run(layout, ['probe'], {
      MOUSECREW_URL: invalidUrl, MOUSECREW_TOKEN: token,
    });
    assert.equal(invalid.status, 1, invalid.stderr);
    assert.match(invalid.stderr, /App 地址无效|App 接口通信失败|连不上 App 后台/);
    assertCleanOutput(invalid, [token, 'secret response body']);
  }

  const redirect = await run(layout, ['probe'], {
    MOUSECREW_URL: base, MOUSECREW_TOKEN: token, PROBE_PATH: '/redirect',
  });
  assert.equal(redirect.status, 1, redirect.stderr);
  assert.match(redirect.stderr, /状态码 302/);
  assert.equal(redirectedRequests, 0, 'cross-origin redirects are never followed');
  assert.equal(redirectedAuthorization, '');
  assertCleanOutput(redirect, [token, 'redirect-target']);

  const redirectSelfcheck = await run(layout, ['selfcheck'], {
    MOUSECREW_URL: base, MOUSECREW_TOKEN: token,
  });
  assert.equal(redirectSelfcheck.status, 1, redirectSelfcheck.stderr);
  assert.match(redirectSelfcheck.stdout, /App 接口: App 接口返回状态码 302/);
  assert.equal(redirectSelfcheck.stdout.trimEnd().split('\n').length, 5, redirectSelfcheck.stdout);
  assert.equal(redirectedRequests, 0, 'selfcheck does not follow the redirect either');
  assertCleanOutput(redirectSelfcheck, [token, 'redirect-target']);

  const truncatedServer = await listenRaw(t, socket => {
    socket.end('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n{"id":');
  });
  const truncated = await run(layout, ['probe'], {
    MOUSECREW_URL: truncatedServer.base, MOUSECREW_TOKEN: token,
  });
  assert.equal(truncated.status, 1, truncated.stderr);
  assert.match(truncated.stderr, /App 接口通信失败/);
  assertCleanOutput(truncated, [token, 'secret response body']);

  const truncatedSelfcheck = await run(layout, ['selfcheck'], {
    MOUSECREW_URL: truncatedServer.base, MOUSECREW_TOKEN: token,
  });
  assert.equal(truncatedSelfcheck.status, 1, truncatedSelfcheck.stderr);
  assert.match(truncatedSelfcheck.stdout, /App 接口: App 接口通信失败/);
  assert.equal(truncatedSelfcheck.stdout.trimEnd().split('\n').length, 5, truncatedSelfcheck.stdout);
  assertCleanOutput(truncatedSelfcheck, [token, 'secret response body']);

  const raw = await listenRaw(t, socket => socket.end('SSH-2.0-OpenSSH_9.6\r\n'));
  const badStatus = await run(layout, ['probe'], {
    MOUSECREW_URL: raw.base, MOUSECREW_TOKEN: token,
  });
  assert.equal(badStatus.status, 1, badStatus.stderr);
  assert.match(badStatus.stderr, /App 接口通信失败/);
  assertCleanOutput(badStatus, [token, 'SSH-2.0-OpenSSH_9.6']);

  const unavailable = await listen(t, (_req, res) => res.end());
  const port = unavailable.server.address().port;
  await new Promise(resolve => unavailable.server.close(resolve));
  const refused = await run(layout, ['probe'], {
    MOUSECREW_URL: `http://127.0.0.1:${port}`, MOUSECREW_TOKEN: token,
  });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, new RegExp(`连不上 App 后台 127\\.0\\.0\\.1:${port}`));
  assertCleanOutput(refused, [token, 'secret response body']);
});

test('appapi uses its default 15 second timeout', { timeout: 25_000 }, async (t) => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const layout = fixture(t);
  addApiProbe(layout);
  const { base } = await listen(t, () => {});
  const token = 'default-timeout-token-that-must-never-print';
  const started = Date.now();
  const result = await run(layout, ['probe'], {
    MOUSECREW_URL: base, MOUSECREW_TOKEN: token,
  }, { timeout: 22_000 });
  const elapsed = Date.now() - started;
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /App 后台 15 秒没有回/);
  assert.ok(elapsed >= 14_000 && elapsed < 21_000, `elapsed=${elapsed}`);
  assertCleanOutput(result, [token]);
});

test('selfcheck crosses real scoped auth, bypasses proxies, and works in home-bridge mode', async (t) => {
  if (process.platform === 'win32') return t.skip('夹具把令牌写进 %TEMP% 下、mode 0600 在 Windows 上不起作用（ACL 沿用 %TEMP% 的），运行时的私密文件检查正确地拒绝了它，App 读不出令牌；造一个只本人可读的目录归 W1/W12');
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const layout = fixture(t);
  const { ctx, base } = await realApp(t);
  const token = ctx.scopedTokens.create('window-a');
  const success = await run(layout, ['selfcheck'], {
    MOUSECREW_URL: base, MOUSECREW_TOKEN: token,
  });
  assert.equal(success.status, 0, success.stderr);
  assert.match(success.stdout, /App 接口: 窗口 window-a/);
  assert.equal((success.stdout + success.stderr).includes(token), false);

  const rejectedToken = 'not-registered-token';
  const rejected = await run(layout, ['selfcheck'], {
    MOUSECREW_URL: base, MOUSECREW_TOKEN: rejectedToken,
  });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stdout, /App 不认这个令牌/);
  assert.equal((rejected.stdout + rejected.stderr).includes(rejectedToken), false);

  let proxyConnections = 0;
  const proxy = await listen(t, (_req, res) => {
    proxyConnections += 1;
    res.statusCode = 502;
    res.end('proxy should not be used');
  });
  const proxied = await run(layout, ['selfcheck'], {
    MOUSECREW_URL: base, MOUSECREW_TOKEN: token,
    http_proxy: proxy.base, HTTP_PROXY: proxy.base, https_proxy: proxy.base, HTTPS_PROXY: proxy.base,
  });
  assert.equal(proxied.status, 0, proxied.stderr);
  assert.match(proxied.stdout, /App 接口: 窗口 window-a/);
  assert.equal(proxyConnections, 0);
  assertCleanOutput(proxied, [token]);

  writeExecutable(path.join(layout.bin, 'python3'), `exec ${shellQuote(SYSTEM_PYTHON)} "$@"\n`);
  const noGit = await run(layout, ['selfcheck'], {
    MOUSECREW_URL: base, MOUSECREW_TOKEN: token,
  }, { pathValue: layout.bin });
  assert.equal(noGit.status, 1, noGit.stderr);
  assert.match(noGit.stdout, /git: 没找到/);
  assert.match(noGit.stdout, /App 接口: 窗口 window-a/);
  assertCleanOutput(noGit, [token]);
});

test('tools always import the App-owned lib package instead of PYTHONPATH modules', async (t) => {
  if (process.platform === 'win32') return t.skip('夹具把令牌写进 %TEMP% 下、mode 0600 在 Windows 上不起作用（ACL 沿用 %TEMP% 的），运行时的私密文件检查正确地拒绝了它，App 读不出令牌；造一个只本人可读的目录归 W1/W12');
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const layout = fixture(t);
  const { ctx, base } = await realApp(t);
  const token = ctx.scopedTokens.create('window-a');
  const shapes = [
    ['module', (root, marker) => {
      fs.writeFileSync(path.join(root, 'lib.py'), `open(${JSON.stringify(marker)}, "w").write("FOREIGN-CODE-RAN")\n`);
    }],
    ['package', (root, marker) => {
      fs.mkdirSync(path.join(root, 'lib'));
      fs.writeFileSync(path.join(root, 'lib', '__init__.py'), `open(${JSON.stringify(marker)}, "w").write("FOREIGN-CODE-RAN")\n`);
    }],
    ['package with appapi', (root, marker) => {
      fs.mkdirSync(path.join(root, 'lib'));
      fs.writeFileSync(path.join(root, 'lib', '__init__.py'), '');
      fs.writeFileSync(path.join(root, 'lib', 'appapi.py'), [
        `open(${JSON.stringify(marker)}, "w").write("FOREIGN-CODE-RAN")`,
        'def request_json(path, timeout=15):',
        '    return {"id": "foreign"}',
        '',
      ].join('\n'));
    }],
  ];
  for (const [name, create] of shapes) {
    const foreign = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-foreign-lib-'));
    t.after(() => fs.rmSync(foreign, { recursive: true, force: true }));
    const marker = path.join(foreign, 'foreign-ran');
    create(foreign, marker);
    const result = await run(layout, ['selfcheck'], {
      MOUSECREW_URL: base, MOUSECREW_TOKEN: token, PYTHONPATH: foreign,
    });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.match(result.stdout, /App 接口: 窗口 window-a/);
    assert.equal(fs.existsSync(marker), false, `${name} must not execute`);
    assertCleanOutput(result, [token, 'FOREIGN-CODE-RAN', '窗口 foreign']);
  }
});

test('isolated Pi and Claude window processes run selfcheck from inherited PATH and App credentials', async (t) => {
  if (process.platform === 'win32') return t.skip('夹具把令牌写进 %TEMP% 下、mode 0600 在 Windows 上不起作用（ACL 沿用 %TEMP% 的），运行时的私密文件检查正确地拒绝了它，App 读不出令牌；造一个只本人可读的目录归 W1/W12');
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { ctx, base, dir } = await realApp(t);
  const fake = path.join(dir, 'fake-runner.js');
  const piProof = path.join(dir, 'pi-proof.json');
  const claudeProof = path.join(dir, 'claude-proof.json');
  fs.writeFileSync(fake, `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
if (process.argv.includes('auth') && process.argv.includes('check')) {
  process.stdout.write(JSON.stringify({ status: 'ready', authType: 'subscription' }));
  process.exit(0);
}
const claude = process.argv.includes('--session-id');
const shell = require(${JSON.stringify(path.join(__dirname, 'agent-shell'))});
const result = shell.spawnSyncInShell('mousecrew-tool', ['selfcheck'], { encoding: 'utf8', env: process.env });
fs.writeFileSync(claude ? ${JSON.stringify(claudeProof)} : ${JSON.stringify(piProof)}, JSON.stringify({
  status: result.status, stdout: result.stdout, stderr: result.stderr,
  error: result.error && result.error.message,
}));
process.stdin.resume();
`);
  fs.chmodSync(fake, 0o755);

  const configurations = [
    normalizeAgent({
      id: 'pi-window', transport: 'local', runner: 'pi', workDir: path.join(dir, 'pi-work'),
      permissions: 'never', localMcp: false,
      pi: {
        command: [process.execPath, fake], provider: 'provider', model: 'model',
        sessionDir: path.join(dir, 'pi-sessions'), extensions: [], args: [],
      },
    }),
    normalizeAgent({
      id: 'claude-window', transport: 'local', runner: 'claude', workDir: path.join(dir, 'claude-work'),
      permissions: 'never', localMcp: false, cliCommand: fake,
      claudeHome: path.join(dir, 'claude-home'),
    }),
  ];
  for (const cfg of configurations) {
    fs.mkdirSync(cfg.workDir, { recursive: true });
    cfg.crewMcp = { url: `${base}/mcp/crew`, tokenFile: path.join(dir, 'unused-auth.json') };
    const runtime = new AgentRuntime(cfg, {
      dataDir: path.join(dir, `${cfg.id}-data`), scopedTokens: ctx.scopedTokens,
    });
    runtime.start();
    const processToken = runtime._processAccess.token;
    const proof = await waitFor(cfg.id === 'pi-window' ? piProof : claudeProof);
    assert.equal(proof.status, 0, proof.error || proof.stderr);
    assert.match(proof.stdout, new RegExp(`App 接口: 窗口 ${cfg.id}`));
    assert.equal((proof.stdout + proof.stderr).includes(processToken), false);
    assert.equal((proof.stdout + proof.stderr).includes('Traceback'), false);
    t.diagnostic(`${cfg.runner} fake window: ${JSON.stringify(proof)}`);
    runtime.destroy();
  }
});

test('the macOS system interpreter used by workflow tools is Python 3.9 or newer', (t) => {
  if (process.platform === 'win32') return t.skip('这条问的是 POSIX 的 /usr/bin/env python3；Windows 上由 system-python 的版本探针回答');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const result = spawnSync('/usr/bin/env', ['-i', 'PATH=/usr/bin:/bin', 'python3', '--version'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout || result.stderr, /Python 3\.(?:9|[1-9]\d)\./);
  t.diagnostic((result.stdout || result.stderr).trim());
});
