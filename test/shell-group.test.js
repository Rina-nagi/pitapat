const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const ShellGroup = require('../kit/core/background/ShellGroup');
const WindowsCommand = require('../kit/core/background/WindowsCommand');
const findGitBash = require('../kit/core/background/findGitBash');
const WindowsProcessIdentity = require('../kit/core/background/WindowsProcessIdentity');
const { ShellCommand } = require('../src/lib/shell-command');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const CommandProcesses = require('./command-processes');

const windows = process.platform === 'win32';
const windowsOnly = { skip: !windows };

function fakeChild() {
  const child = new EventEmitter();
  child.pid = 999991;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

function directories(root) {
  return fs.readdirSync(root).filter(name => name.startsWith('mousecrew-shell-'));
}

function fixture(t) {
  const { root } = temporaryRoot(t);
  const groups = [];
  t.after(async () => {
    for (const group of groups) {
      if (!windows && group.child.pid && group.child.exitCode !== undefined) {
        try { process.kill(-group.child.pid, 'SIGKILL'); } catch (error) {
          if (!['ESRCH', 'EPERM'].includes(error.code)) throw error;
        }
      }
      if (group.child.pid && group.child.exitCode === null && group.child.signalCode === null) {
        const closed = once(group.child, 'close');
        await group.stop();
        await closed;
      }
    }
  });
  return { root, start(command, options = {}) {
    const group = ShellGroup.start(command, { cwd: root, env: process.env, stdio: 'pipe', directory: root, ...options });
    group.child.stderr.pipe(process.stderr, { end: false });
    groups.push(group);
    return group;
  } };
}

test('ShellGroup POSIX passes the exact shell, arguments and four options', { skip: windows }, t => {
  const f = fixture(t);
  const child = fakeChild();
  const env = { TEST_VALUE: 'kept' };
  let captured;
  const group = f.start('printf test', { env, spawn: (...args) => { captured = args; return child; } });
  assert.equal(group.child, child);
  assert.equal(group.identity, null);
  assert.deepEqual(captured, ['/bin/sh', ['-c', 'printf test'], { cwd: f.root, env, detached: true, stdio: 'pipe' }]);
  child.emit('close', 0);
});

test('ShellGroup Windows passes Git Bash, wrapped command and only group identity additions', windowsOnly, t => {
  const f = fixture(t);
  const child = fakeChild();
  const env = { TEST_VALUE: 'kept' };
  let captured;
  const group = f.start('printf test', { env, spawn: (...args) => { captured = args; return child; } });
  assert.ok(group.identity instanceof WindowsProcessIdentity);
  assert.equal(group.identity.child, child);
  assert.deepEqual(captured, [findGitBash(), ['-c', new WindowsCommand('printf test').text], {
    cwd: f.root, env: { ...env, ...group.identity.environment }, detached: false, windowsHide: true, stdio: 'pipe',
  }]);
  assert.equal(directories(f.root).length, 1);
  child.emit('close', 0);
  assert.deepEqual(directories(f.root), []);
});

test(`ShellCommand preserves the captured ${process.platform} baseline spawn contract`, async t => {
  const child = fakeChild();
  const env = { TEST_VALUE: 'kept' };
  let captured;
  const command = new ShellCommand({ command: 'printf baseline', cwd: process.cwd(), env,
    spawn: (...args) => { captured = args; return child; } });
  const done = once(command, 'done');
  command.start();
  const prefix = '(builtin read -r s </proc/$$/stat;builtin read -r w </proc/$$/winpid;builtin printf \'%s\\n%s\\n%s\\n\' "$$" "$w" "$s") 2>/dev/null >"$MOUSECREW_GROUP_FILE"||builtin :; ';
  const options = windows ? { cwd: process.cwd(), env: { TEST_VALUE: 'kept',
    MOUSECREW_GROUP_FILE: command._group.identity.environment.MOUSECREW_GROUP_FILE,
    MOUSECREW_COMMAND_TOKEN: command._group.identity.marker }, detached: false, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'] } : { cwd: process.cwd(), env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] };
  assert.deepEqual(captured, [windows ? findGitBash() : '/bin/sh', ['-c', windows ? prefix + 'printf baseline' : 'printf baseline'], options]);
  if (windows) {
    assert.equal(path.dirname(command._group.identity.file), command._group.directory);
    assert.equal(path.dirname(command._group.directory), os.tmpdir());
  }
  child.stdout.end();
  child.stderr.end();
  child.emit('close', 0);
  assert.equal((await done)[0].exitCode, 0);
});

test('ShellGroup rejects an overlong Windows command before spawn or directory creation', windowsOnly, t => {
  const f = fixture(t);
  let calls = 0;
  assert.throws(() => f.start('x'.repeat(WindowsCommand.maxLength + 1), { spawn: () => { calls++; } }),
    { message: `Windows 上一条命令最长 ${WindowsCommand.maxLength} 个字符，长的写进脚本文件再跑` });
  assert.equal(calls, 0);
  assert.deepEqual(directories(f.root), []);
});

test('ShellGroup rejects missing Git Bash before spawn or directory creation', windowsOnly, t => {
  const f = fixture(t);
  let calls = 0;
  t.mock.method(fs, 'accessSync', () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); });
  assert.throws(() => f.start('echo test', { spawn: () => { calls++; } }),
    { message: '没找到 Git Bash。请安装 Git for Windows：https://git-scm.com/download/win，或将 bash.exe 所在目录加入 PATH。' });
  assert.equal(calls, 0);
  assert.deepEqual(directories(f.root), []);
});

test('ShellGroup rejects a missing or empty directory without spawning on either platform', () => {
  let calls = 0;
  for (const directory of [undefined, null, '', ' ', 0]) {
    assert.throws(() => ShellGroup.start('echo test', { directory, spawn: () => { calls++; } }), TypeError);
  }
  assert.equal(calls, 0);
});

test('ShellGroup cleans its Windows directory then rethrows the original synchronous spawn error', windowsOnly, t => {
  const f = fixture(t);
  const error = new Error('synthetic spawn failure');
  assert.throws(() => f.start('echo test', { spawn: () => {
    assert.equal(directories(f.root).length, 1);
    throw error;
  } }), actual => actual === error);
  assert.deepEqual(directories(f.root), []);
});

test('ShellGroup cleans its Windows directory after a real asynchronous spawn error', windowsOnly, async t => {
  const f = fixture(t);
  const group = f.start('echo test', { spawn: (_executable, args, options) => spawn(path.join(f.root, 'absent.exe'), args, options) });
  assert.equal(directories(f.root).length, 1);
  const closed = once(group.child, 'close').catch(() => {});
  const [error] = await once(group.child, 'error');
  assert.equal(error.code, 'ENOENT');
  assert.equal(group.cleanupError, null);
  assert.deepEqual(directories(f.root), []);
  await closed;
});

test('ShellGroup closes simultaneous Windows groups without touching a still-running peer', windowsOnly, async t => {
  const f = fixture(t);
  const first = f.start('printf first');
  const peer = f.start(CommandProcesses.node('setInterval(()=>{},1000)', []));
  const last = f.start('printf last');
  const firstClosed = once(first.child, 'close');
  const lastClosed = once(last.child, 'close');
  assert.equal(directories(f.root).length, 3);
  await Promise.all([firstClosed, lastClosed]);
  assert.deepEqual(directories(f.root), [path.basename(peer.directory)]);
  assert.equal(first.cleanupError, null);
  assert.equal(last.cleanupError, null);
  const peerClosed = once(peer.child, 'close');
  await peer.stop();
  await peerClosed;
  assert.equal(peer.cleanupError, null);
  assert.deepEqual(directories(f.root), []);
});

test('ShellGroup records Windows cleanup failure instead of throwing from an event listener', windowsOnly, t => {
  const f = fixture(t);
  const child = fakeChild();
  const group = f.start('echo test', { spawn: () => child });
  const error = new Error('synthetic directory cleanup failure');
  const remove = fs.rmdirSync;
  t.mock.method(fs, 'rmdirSync', target => {
    if (target === group.directory) throw error;
    return remove(target);
  });
  assert.doesNotThrow(() => child.emit('close', 0));
  assert.equal(group.cleanupError, error);
  remove(group.directory);
});

test('ShellGroup stop removes a descendant that ignores SIGTERM on either platform', { timeout: 60000 }, async t => {
  const f = fixture(t);
  const processes = new CommandProcesses(t);
  const marker = path.join(f.root, 'ready.json').replaceAll('\\', '/');
  const script = `const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(${JSON.stringify(marker + '.tmp')},JSON.stringify(process.pid));fs.renameSync(${JSON.stringify(marker + '.tmp')},${JSON.stringify(marker)});setInterval(()=>{},1000);`;
  const group = f.start(`${CommandProcesses.node(script, [processes.marker])} >/dev/null & wait`);
  const closed = once(group.child, 'close');
  await CommandProcesses.waitFor(() => fs.existsSync(marker), 10000);
  const pid = JSON.parse(fs.readFileSync(marker, 'utf8'));
  const alive = () => {
    if (process.platform === 'linux') {
      try { if (/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))) return false; }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    }
    return processes.alive(pid);
  };
  assert.equal(alive(), true);
  await group.stop();
  await assert.doesNotReject(CommandProcesses.waitFor(() => !alive(), 10000), 'ignoring descendant survived ShellGroup.stop');
  assert.equal(alive(), false, 'ignoring descendant survived ShellGroup.stop');
  await closed;
  assert.deepEqual(directories(f.root), []);
  assert.equal(group.cleanupError, null);
});

test('ShellGroup zero grace synchronously signals TERM and KILL and removes a real ignoring descendant', { skip: windows, timeout: 15000 }, async t => {
  const f = fixture(t);
  const processes = new CommandProcesses(t);
  const marker = path.join(f.root, 'ready-zero.json');
  const script = `const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(${JSON.stringify(marker + '.tmp')},JSON.stringify(process.pid));fs.renameSync(${JSON.stringify(marker + '.tmp')},${JSON.stringify(marker)});setInterval(()=>{},1000);`;
  const group = f.start(`${CommandProcesses.node(script, [processes.marker])} >/dev/null & wait`);
  const closed = once(group.child, 'close');
  await CommandProcesses.waitFor(() => fs.existsSync(marker), 10000);
  const pid = JSON.parse(fs.readFileSync(marker, 'utf8'));
  const alive = () => {
    if (process.platform === 'linux') {
      try { if (/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))) return false; }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    }
    return processes.alive(pid);
  };
  assert.equal(alive(), true);
  const kill = process.kill.bind(process);
  const signals = [];
  t.mock.method(process, 'kill', (target, signal) => {
    if (target === -group.child.pid && ['SIGTERM', 'SIGKILL'].includes(signal)) signals.push(signal);
    return kill(target, signal);
  });
  const stopping = group.stop(0);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'], 'both signals are sent before stop returns, without a grace timer');
  await stopping;
  await CommandProcesses.waitFor(() => !alive(), 5000);
  assert.equal(alive(), false);
  await closed;
  assert.deepEqual(directories(f.root), []);
  assert.equal(group.cleanupError, null);
});

test('ShellGroup stop after natural exit resolves on either platform', async t => {
  const f = fixture(t);
  const group = f.start('printf done');
  await once(group.child, 'close');
  await assert.doesNotReject(group.stop());
  assert.equal(group.cleanupError, null);
  assert.deepEqual(directories(f.root), []);
});

test('ShellGroup Windows stop rejects a returned reason but accepts an absent reason', windowsOnly, async t => {
  const modulePath = require.resolve('../kit/core/background/ShellGroup');
  const stopPath = require.resolve('../kit/core/background/stopWindowsProcessGroup');
  const original = require.cache[modulePath];
  let result = { stopped: false, reason: 'synthetic stop refusal' };
  t.mock.method(require.cache[stopPath], 'exports', async () => result);
  delete require.cache[modulePath];
  const Group = require(modulePath);
  t.after(() => { require.cache[modulePath] = original; });
  const group = new Group();
  group.identity = { stopRequest: {} };
  await assert.rejects(group.stop(), { message: 'synthetic stop refusal' });
  result = { stopped: false };
  await assert.doesNotReject(group.stop());
});

test('ShellGroup Windows cleans during stop while the cached identity still collects descendants', windowsOnly, async t => {
  const f = fixture(t);
  const processes = new CommandProcesses(t);
  const marker = path.join(f.root, 'ready.json').replaceAll('\\', '/');
  const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)},JSON.stringify(process.pid));setInterval(()=>{},1000);`;
  const group = f.start(`${CommandProcesses.node(script, [processes.marker])} >/dev/null & wait`);
  await CommandProcesses.waitFor(() => fs.existsSync(marker), 10000);
  await group.identity.ready;
  let stopping = true;
  let closedDuringStop = false;
  group.child.once('close', () => {
    closedDuringStop = stopping;
    assert.deepEqual(directories(f.root), []);
    assert.ok(group.identity.read());
  });
  await group.stop();
  stopping = false;
  assert.equal(closedDuringStop, true);
  assert.deepEqual(processes.finish(), []);
  assert.equal(group.cleanupError, null);
});

test('ShellGroup cleans once on the first error or close and never stops itself', windowsOnly, t => {
  const f = fixture(t);
  const child = fakeChild();
  const group = f.start('echo test', { spawn: () => child });
  let stops = 0;
  group.stop = () => { stops++; };
  const dispose = t.mock.method(group.identity, 'dispose');
  const remove = t.mock.method(fs, 'rmdirSync');
  child.emit('error', new Error('synthetic error'));
  child.emit('close', 1);
  assert.equal(dispose.mock.callCount(), 1);
  assert.equal(remove.mock.calls.filter(call => call.arguments[0] === group.directory).length, 1);
  assert.deepEqual(directories(f.root), []);
  assert.equal(stops, 0);
});
