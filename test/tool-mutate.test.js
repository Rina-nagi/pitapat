const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { shellQuote } = require('./shell-quote');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const perms = require('./permission-fixture');

const ROOT = path.resolve(__dirname, '..');
const TOOL = path.join(ROOT, 'kit', 'tools', 'mutate.py');
const { toolPython: PYTHON, spawnPath: PYTHON_PATH, flags: PYTHON_FLAGS, toolSkip: PYTHON_SKIP } = require('./system-python');
const { readPid } = require('./read-pid');
const { waitFor } = require('./tool-test-run-windows-helpers');
const { bash: SHELL_BASH, skip: SHELL_SKIP, spawnSyncInShell } = require('./agent-shell');

function fixture(t, cleanup = true) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-mutate-test-'));
  if (cleanup) t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(repo);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(repo, 'f.txt'), 'alpha\nbeta\ndup\ndup\n');
  const env = {
    PATH: PYTHON_PATH, LANG: 'en_US.UTF-8', HOME: home,
    MOUSECREW_TEST_RUN_SLOT_DIR: path.join(tmp, 'slots'),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  };
  if (process.platform === 'win32') {
    env.PATH = [path.dirname(SHELL_BASH), path.join(path.dirname(path.dirname(SHELL_BASH)), 'usr', 'bin'), PYTHON_PATH].join(path.delimiter);
    Object.assign(env, { SystemRoot: process.env.SystemRoot, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: tmp, TMP: tmp });
  }
  for (const args of [['init', '-q'], ['add', 'f.txt'], ['commit', '-qm', 'init']]) {
    const out = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
  }
  return { tmp, repo, home, env, file: path.join(repo, 'f.txt') };
}

function run(f, args, options = {}) {
  return spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TOOL, ...args], {
    cwd: f.repo, env: f.env, encoding: 'utf8', ...options,
  });
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// 等子进程退出，但到 deadline 就停：子孙要活 120 秒，不设上限的话 KILL 那两下被拿掉时
// 这条测试会挂在 node:test 的 20 秒超时上，还留下一整组活进程没收。
async function exitWithin(child, deadline) {
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test('mutate：家里自测的判定、锚点、expect、管道和原字节还原', (t) => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const f = fixture(t);
  const original = fs.readFileSync(f.file);
  let out = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', 'grep', '-q', 'alpha', 'f.txt']);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(fs.readFileSync(f.file), original);

  out = run(f, ['f.txt', '--from', 'beta', '--to', 'BETA', '--', 'grep', '-q', 'alpha', 'f.txt']);
  assert.equal(out.status, 1);
  out = run(f, ['f.txt', '--from', 'dup', '--to', 'DUP', '--', 'false']);
  assert.equal(out.status, 2);
  assert.match(out.stdout, /第 3 行/);
  assert.match(out.stdout, /第 4 行/);
  out = run(f, ['f.txt', '--from', 'missing', '--to', 'X', '--', 'false']);
  assert.equal(out.status, 2);

  fs.appendFileSync(f.file, 'uncommitted\n');
  const dirty = fs.readFileSync(f.file);
  out = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', 'grep', '-q', 'alpha', 'f.txt']);
  assert.equal(out.status, 0);
  assert.deepEqual(fs.readFileSync(f.file), dirty);

  out = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--expect', 'not ok 3', '--', 'sh', '-c', 'echo "not ok 3 - x"; exit 1']);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  out = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--expect', 'not ok 9', '--', 'sh', '-c', 'echo "not ok 3 - x"; exit 1']);
  assert.equal(out.status, 1);
  out = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--expect', 'green name', '--', 'sh', '-c', 'printf "✔ green name\n✖ red name\n✖ failing tests:\n✖ red name\n"; exit 1']);
  assert.equal(out.status, 1);
  out = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--expect', 'parent gate', '--', 'sh', '-c', 'printf "▶ parent gate\n  ✖ leaf one\n✖ parent gate\n✖ failing tests:\n✖ leaf one\n"; exit 1']);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  out = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', 'no-such-command-for-test']);
  assert.equal(out.status, 2);
  assert.deepEqual(fs.readFileSync(f.file), dirty);

  out = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', 'grep', '-h', '-c', '.', 'f.txt']);
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.deepEqual(fs.readFileSync(f.file), dirty);

  out = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', 'sh', '-c', 'false | true']);
  assert.equal(out.status, 2);
  assert.match(out.stdout, /管道/);
  if (process.platform === 'win32') {
    out = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', 'sh.exe', '-c', 'false | true']);
    assert.equal(out.status, 2);
    assert.match(out.stdout, /管道/);
  }

  const from = path.join(f.tmp, 'from.txt');
  fs.writeFileSync(from, 'alpha\n');
  out = run(f, ['f.txt', '--from', `@${from}`, '--to', 'ALPHA', '--', 'grep', '-q', '^ALPHA$', 'f.txt']);
  assert.equal(out.status, 1);
});

test('mutate：TERM 先还原并收测试进程；kill -9 留条子且下一发先报条子', async (t) => {
  if (process.platform === 'win32') return t.skip('SIGTERM、SIGKILL 和 POSIX 进程组语义仅适用于 POSIX');
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const f = fixture(t);
  fs.appendFileSync(f.file, 'uncommitted\n');
  const original = fs.readFileSync(f.file);
  const pidFile = path.join(f.tmp, 'child.pid');
  let escapedPid = 0;
  t.after(() => { if (escapedPid && alive(escapedPid)) process.kill(escapedPid, 'SIGTERM'); });
  const args = [...PYTHON_FLAGS, '-B', '-E', TOOL, 'f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', 'sh', '-c', `exec >/dev/null 2>&1; echo $$ > ${shellQuote(pidFile)}; sleep 60`];
  let child = spawn(PYTHON, args, { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(f.file, 'utf8').startsWith('ALPHA'), 'mutation did not start');
  const testPid = await readPid(pidFile, 'mutated test child pid never became readable');
  child.kill('SIGTERM');
  const [code] = await once(child, 'close');
  assert.equal(code, 2);
  assert.deepEqual(fs.readFileSync(f.file), original);
  await waitFor(() => !alive(testPid), 'test child survived TERM');
  const marks = path.join(f.home, '.cache', 'mousecrew-mutate');
  assert.deepEqual(fs.existsSync(marks) ? fs.readdirSync(marks) : [], []);

  fs.rmSync(pidFile, { force: true });
  child = spawn(PYTHON, args, { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(f.file, 'utf8').startsWith('ALPHA'), 'second mutation did not start');
  escapedPid = await readPid(pidFile, 'second mutated test child pid never became readable');
  child.kill('SIGKILL');
  await once(child, 'close');
  if (alive(escapedPid)) process.kill(escapedPid, 'SIGTERM');
  assert.ok(fs.readFileSync(f.file, 'utf8').startsWith('ALPHA'));
  const blocked = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', 'false']);
  assert.equal(blocked.status, 2);
  assert.match(blocked.stdout, /备份/);
  assert.doesNotMatch(blocked.stdout, /锚点没命中/);
  const backup = fs.readdirSync(marks).find(name => name.endsWith('.orig'));
  fs.copyFileSync(path.join(marks, backup), f.file);
  const recovered = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', 'grep', '-q', 'alpha', 'f.txt']);
  assert.equal(recovered.status, 0);
  assert.deepEqual(fs.readFileSync(f.file), original);
});

test('mutate：超时还原、测试留树上东西会提示、help 在最小 PATH 下可用', (t) => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const f = fixture(t);
  const original = fs.readFileSync(f.file);
  let out = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--timeout', '1', '--', 'sleep', '60']);
  assert.equal(out.status, 1);
  assert.deepEqual(fs.readFileSync(f.file), original);
  out = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', 'sh', '-c', 'touch dropping; exit 1']);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /工作树\s+⚠️/);
  assert.match(out.stdout, /dropping/);
  const help = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TOOL, '--help'], { encoding: 'utf8', env: { PATH: PYTHON_PATH } });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--from/);
});

test('mutate：起测试命令时带 TEST_RUN_LOG_ONLY=1，文件照旧还原', (t) => {
  if (SHELL_SKIP) return t.skip(SHELL_SKIP);
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const f = fixture(t);
  const original = fs.readFileSync(f.file);
  const out = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', 'sh', '-c', 'echo "logonly=$TEST_RUN_LOG_ONLY"; exit 1']);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /logonly=1/);
  assert.deepEqual(fs.readFileSync(f.file), original);
});

test('mutate：Windows timeout 0 等测试自然退出并还原', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 30000 }, (t) => {
  const f = fixture(t);
  const original = fs.readFileSync(f.file);
  const start = Date.now();
  const out = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--timeout', '0', '--', PYTHON, '-c', 'import sys,time;time.sleep(2);print("natural-end");sys.exit(1)'], { timeout: 25000 });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.ok(Date.now() - start >= 2000);
  assert.match(out.stdout, /^natural-end\r?$/m);
  assert.match(out.stdout, /红了（退出码 1）/);
  assert.doesNotMatch(out.stdout + out.stderr, /到点没退/);
  assert.deepEqual(fs.readFileSync(f.file), original);
});

test('mutate：Windows 读不到进程表仍收根并还原文件', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 30000 }, (t) => {
  const f = fixture(t);
  const original = fs.readFileSync(f.file);
  const code = [
    'import runpy,subprocess,sys',
    `sys.path.insert(0,${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})`,
    'import lib.proctree',
    'def fail(): raise OSError("process table unavailable")',
    'lib.proctree.windows_processes=fail',
    'real_popen=subprocess.Popen',
    'children=[]',
    'def record(*a,**kw):',
    '  p=real_popen(*a,**kw)',
    '  if a[0][0]==sys.executable: children.append(p)',
    '  return p',
    'subprocess.Popen=record',
    `sys.argv=[${JSON.stringify(TOOL)},'f.txt','--from','alpha','--to','ALPHA','--timeout','2','--',sys.executable,'-c','import time;time.sleep(30)']`,
    `try: runpy.run_path(${JSON.stringify(TOOL)},run_name='__main__')`,
    'except SystemExit as e: code=e.code',
    'print("RESULT=%s ROOT_ENDED=%s" % (code,bool(children and children[0].poll() is not None)))',
  ].join('\n');
  const result = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', code], {
    cwd: f.repo, env: f.env, encoding: 'utf8', timeout: 25000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /RESULT=1 ROOT_ENDED=True/);
  assert.match(result.stderr, /读不到进程表，没法确认收干净了/);
  assert.deepEqual(fs.readFileSync(f.file), original);
  const marks = path.join(f.home, '.cache', 'mousecrew-mutate');
  assert.deepEqual(fs.existsSync(marks) ? fs.readdirSync(marks) : [], []);
});

// 到点 / Ctrl-C 之后 mutate 先 TERM、5 秒后对整组 KILL，下面这几条验的就是那一下：
// 子孙和该忽略 TERM 的根自己活 120 秒（比测试限时 20 秒长得多），不发 KILL 就退不出来。
const KILL_GRACE_MS = 5000;
const KILL_SLACK_MS = 4000;
const SELF_EXIT_SECONDS = 120;
// 这两条验的整组收人靠 POSIX 的进程组（setpgid + kill(-pgid)）和真能分别发的 SIGTERM / SIGKILL。
const POSIX_GROUP_SKIP = '进程组（setpgid + kill(-pgid)）和能分别发的 SIGTERM / SIGKILL 只有 POSIX 才有：这条验的是到点、Ctrl-C 之后按进程组收整组，Windows 上验不了';
const POSIX_PIPE_SKIP = '子孙靠 start_new_session（setsid）脱出进程组、让 mutate 收不到它，只有 POSIX 才有：这条在 Windows 上验不了，Windows 那半由「Windows 读表失败时子孙继承输出管道仍及时还原」那条验';

for (const mode of ['timeout', 'interrupt', 'interrupt-twice', 'timeout-ps-fails', 'timeout-root-ignores']) {
  test(`mutate：POSIX ${mode} 后根已退仍收同组抗 TERM 子孙`, { skip: process.platform === 'win32' ? POSIX_GROUP_SKIP : PYTHON_SKIP, timeout: 20000 }, async (t) => {
    const f = fixture(t);
    const original = fs.readFileSync(f.file);
    if (mode === 'timeout-ps-fails') {
      const bin = path.join(f.tmp, 'bin');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      f.env.PATH = `${bin}${path.delimiter}${f.env.PATH}`;
    }
    const ready = path.join(f.tmp, 'group-ready');
    const leaf = `import os,signal,time;signal.signal(signal.SIGTERM,signal.SIG_IGN);open(${JSON.stringify(ready)},'w').write(str(os.getpgrp()));time.sleep(${SELF_EXIT_SECONDS})`;
    const root = `import signal,subprocess,sys,time;${mode === 'timeout-root-ignores' ? 'signal.signal(signal.SIGTERM,signal.SIG_IGN);' : ''}subprocess.Popen([sys.executable,'-c',${JSON.stringify(leaf)}]);time.sleep(${SELF_EXIT_SECONDS})`;
    // 根和子孙是两层 Python，机器一忙起来要好几秒：到点得晚于子孙报到，不然没人可收。
    const secs = mode.startsWith('timeout') ? 5 : 0;
    const args = [...PYTHON_FLAGS, '-B', '-E', TOOL, 'f.txt', '--from', 'alpha', '--to', 'ALPHA', '--timeout', String(secs), '--', PYTHON, '-c', root];
    const startedAt = Date.now();
    const child = spawn(PYTHON, args, { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const closed = once(child, 'close');
    await waitFor(() => fs.existsSync(ready) && /^\d+$/.test(fs.readFileSync(ready, 'utf8')), '同组子孙未报到');
    const pgid = Number(fs.readFileSync(ready, 'utf8'));
    const interruptedAt = Date.now();
    if (!mode.startsWith('timeout')) child.kill('SIGINT');
    if (mode === 'interrupt-twice') {
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(child.exitCode, null, '第一次中断后不应在子孙存活时退出');
      assert.ok(fs.readFileSync(f.file, 'utf8').startsWith('ALPHA'));
      child.kill('SIGINT');
    }
    // 5 秒那份宽限从 mutate 的 stop_at 起算：到点模式是 spawn 之后 --timeout 秒，中断模式是收到 Ctrl-C 那一刻。
    const stoppedAt = mode.startsWith('timeout') ? startedAt + secs * 1000 : interruptedAt;
    if (!await exitWithin(child, stoppedAt + KILL_GRACE_MS + KILL_SLACK_MS)) {
      try { process.kill(-pgid, 'SIGKILL'); } catch { /* 整组已经没了 */ }
      await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 3000))]);
      assert.fail(`mutate 在 5 秒 KILL 之后 ${KILL_SLACK_MS / 1000} 秒内没退出（输出：${output}）`);
    }
    const code = child.exitCode;
    const ps = spawnSync('ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8' });
    assert.equal(ps.status, 0, ps.stderr);
    const live = ps.stdout.split('\n').map(line => line.trim().split(/\s+/))
      .filter(([group, state]) => Number(group) === pgid && state && !state.startsWith('Z'));
    if (live.length) process.kill(-pgid, 'SIGKILL');
    await closed;
    assert.equal(code, mode.startsWith('timeout') ? 1 : 2, output);
    if (mode === 'timeout-ps-fails') assert.match(output, /没法确认收干净了/);
    if (mode === 'interrupt-twice') assert.ok(Date.now() - interruptedAt < 4500, output);
    assert.deepEqual(fs.readFileSync(f.file), original);
    assert.deepEqual(live, [], `mutate 退出时同组仍有活进程：${JSON.stringify(live)}\n${output}`);
  });
}

test('mutate：POSIX 根已退出但子孙继承输出管道时及时还原', { skip: process.platform === 'win32' ? POSIX_PIPE_SKIP : PYTHON_SKIP, timeout: 15000 }, async (t) => {
  const f = fixture(t);
  const ready = path.join(f.tmp, 'ready');
  const release = path.join(f.tmp, 'release');
  const done = path.join(f.tmp, 'done');
  const leaf = `import os,time;open(${JSON.stringify(ready)},'w').write('ready');end=time.monotonic()+8\nwhile not os.path.exists(${JSON.stringify(release)}) and time.monotonic()<end:time.sleep(.05)\nopen(${JSON.stringify(done)},'w').close()`;
  const root = `import os,subprocess,sys,time;subprocess.Popen([sys.executable,'-c',${JSON.stringify(leaf)}],start_new_session=True)\nwhile not os.path.exists(${JSON.stringify(ready)}):time.sleep(.01)`;
  const start = Date.now();
  const out = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--timeout', '0', '--', PYTHON, '-c', root], { timeout: 12000 });
  fs.writeFileSync(release, 'release');
  const elapsed = Date.now() - start;
  await waitFor(() => fs.existsSync(done), 'test descendant did not exit');
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.ok(elapsed < 5000, out.stdout + out.stderr);
  assert.match(out.stderr, /输出管道仍未关闭/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'alpha\nbeta\ndup\ndup\n');
});

test('mutate：Windows 读表失败时子孙继承输出管道仍及时还原', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 20000 }, async (t) => {
  const f = fixture(t);
  const ready = path.join(f.tmp, 'ready');
  const release = path.join(f.tmp, 'release');
  const done = path.join(f.tmp, 'done');
  const leaf = `import os,time;open(${JSON.stringify(ready)},'w').write('ready');end=time.monotonic()+12\nwhile not os.path.exists(${JSON.stringify(release)}) and time.monotonic()<end:time.sleep(.05)\nopen(${JSON.stringify(done)},'w').close()`;
  const root = `import os,subprocess,sys,time;subprocess.Popen([sys.executable,'-c',${JSON.stringify(leaf)}])\nwhile not os.path.exists(${JSON.stringify(ready)}):time.sleep(.01)\ntime.sleep(20)`;
  const code = [
    'import runpy,sys',
    `sys.path.insert(0,${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})`,
    'import lib.proctree',
    'def fail(): raise OSError("process table unavailable")',
    'lib.proctree.windows_processes=fail',
    `sys.argv=[${JSON.stringify(TOOL)},'f.txt','--from','alpha','--to','ALPHA','--timeout','2','--',sys.executable,'-c',${JSON.stringify(root)}]`,
    `runpy.run_path(${JSON.stringify(TOOL)},run_name='__main__')`,
  ].join('\n');
  const start = Date.now();
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', code], { cwd: f.repo, env: f.env, encoding: 'utf8', timeout: 15000 });
  fs.writeFileSync(release, 'release');
  const elapsed = Date.now() - start;
  await waitFor(() => fs.existsSync(done), 'test descendant did not exit');
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.ok(elapsed < 8000, out.stdout + out.stderr);
  assert.match(out.stderr, /读不到进程表，没法确认收干净了/);
  assert.match(out.stderr, /输出管道仍未关闭/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'alpha\nbeta\ndup\ndup\n');
});

test('mutate：Windows 文件读不了或备份写不进时不动原文件', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 60000 }, (t) => {
  const f = fixture(t);
  const original = fs.readFileSync(f.file);
  const args = ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', PYTHON, '-c', 'pass'];
  perms.restricting(f.file, 0o000, 0o600, () => {
    const out = run(f, args);
    assert.equal(out.status, 2, out.stdout + out.stderr);
    assert.ok(out.stderr.includes(f.file), out.stderr);
  });
  assert.deepEqual(fs.readFileSync(f.file), original);
  const marks = path.join(f.home, '.cache', 'mousecrew-mutate');
  assert.equal(fs.existsSync(marks), false);
  fs.mkdirSync(marks, { recursive: true });
  perms.restricting(marks, 0o000, 0o700, () => {
    const out = run(f, args);
    assert.equal(out.status, 2, out.stdout + out.stderr);
    assert.ok(out.stderr.includes(marks), out.stderr);
  });
  assert.deepEqual(fs.readFileSync(f.file), original);
  perms.restricting(marks, 0o500, 0o700, () => {
    const out = run(f, args);
    assert.equal(out.status, 2, out.stdout + out.stderr);
    assert.ok(out.stderr.includes(marks), out.stderr);
  });
  assert.deepEqual(fs.readFileSync(f.file), original);
  assert.deepEqual(fs.readdirSync(marks), []);
});

test('mutate：Windows 写回后读不出时保留备份与条子并退 3', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 60000 }, (t) => {
  const f = fixture(t);
  const original = fs.readFileSync(f.file);
  const driver = [
    'import builtins,os,runpy,sys',
    `target=os.path.normcase(os.path.abspath(${JSON.stringify(f.file)}))`,
    'real_open=builtins.open',
    'reads=0',
    'def failing_open(path, mode="r", *args, **kwargs):',
    '  global reads',
    '  if isinstance(path,(str,bytes,os.PathLike)) and os.path.normcase(os.path.abspath(path))==target and mode=="rb":',
    '    reads+=1',
    '    if reads==2: raise PermissionError("readback blocked")',
    '  return real_open(path,mode,*args,**kwargs)',
    'builtins.open=failing_open',
    `sys.argv=[${JSON.stringify(TOOL)},${JSON.stringify(f.file)},'--from','alpha','--to','ALPHA','--',sys.executable,'-c','import sys;sys.exit(1)']`,
    `runpy.run_path(${JSON.stringify(TOOL)},run_name='__main__')`,
  ].join('\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', driver], { cwd: f.repo, env: f.env, encoding: 'utf8', timeout: 55000 });
  assert.equal(out.status, 3, out.stdout + out.stderr);
  const marks = path.join(f.home, '.cache', 'mousecrew-mutate');
  assert.ok(fs.readdirSync(marks).some(name => name.endsWith('.path')));
  const backup = fs.readdirSync(marks).find(name => name.endsWith('.orig'));
  assert.ok(backup);
  assert.deepEqual(fs.readFileSync(path.join(marks, backup)), original);
  assert.deepEqual(fs.readFileSync(f.file), original);
});

function windowsBreakAt(t, phase, force = false) {
  const f = fixture(t);
  const original = fs.readFileSync(f.file);
  const ready = path.join(f.tmp, `ready-${phase}`);
  const release = path.join(f.tmp, `release-${phase}`);
  const received = path.join(f.tmp, `received-${phase}`);
  const wantedMode = phase === 'before' ? 'rb' : 'wb';
  const wantedCount = phase === 'before' ? 1 : 2;
  const wrapped = [
    'import builtins,os,runpy,signal,sys,time',
    `target=os.path.normcase(os.path.abspath(${JSON.stringify(f.file)}))`,
    'original_open=builtins.open',
    'original_signal=signal.signal',
    'def observed_signal(number,handler):',
    '  if number != signal.SIGBREAK:return original_signal(number,handler)',
    '  def wrapped_handler(*args):',
    '    result=handler(*args)',
    `    with original_open(${JSON.stringify(received)},'w') as f:f.write('received')`,
    '    return result',
    '  return original_signal(number,wrapped_handler)',
    'signal.signal=observed_signal',
    'count=0',
    'def gated_open(path,mode="r",*args,**kwargs):',
    '  global count',
    `  if isinstance(path,(str,bytes,os.PathLike)) and os.path.normcase(os.path.abspath(path))==target and mode==${JSON.stringify(wantedMode)}:`,
    '    count+=1',
    `    if count==${wantedCount}:`,
    `      with original_open(${JSON.stringify(ready)},'w') as f: f.write('ready')`,
    '      deadline=time.monotonic()+15',
    `      while not os.path.exists(${JSON.stringify(release)}) and time.monotonic()<deadline: time.sleep(0.05)`,
    '  return original_open(path,mode,*args,**kwargs)',
    'builtins.open=gated_open',
    `sys.argv=[${JSON.stringify(TOOL)},${JSON.stringify(f.file)},'--from','alpha','--to','ALPHA','--',sys.executable,'-c','import sys;sys.exit(1)']`,
    `runpy.run_path(${JSON.stringify(TOOL)},run_name='__main__')`,
  ].join('\n');
  const controller = [
    'import ctypes,os,subprocess,sys,time',
    'si=subprocess.STARTUPINFO();si.dwFlags |= subprocess.STARTF_USESHOWWINDOW;si.wShowWindow=0',
    `p=subprocess.Popen([sys.executable,'-c',${JSON.stringify(wrapped)}],stdout=subprocess.PIPE,stderr=subprocess.STDOUT,creationflags=subprocess.CREATE_NEW_CONSOLE|subprocess.CREATE_NEW_PROCESS_GROUP,startupinfo=si)`,
    'try:',
    '  deadline=time.monotonic()+15',
    `  while not os.path.exists(${JSON.stringify(ready)}) and p.poll() is None and time.monotonic()<deadline: time.sleep(0.05)`,
    `  if not os.path.exists(${JSON.stringify(ready)}): raise RuntimeError('阶段没有报到')`,
    ...(force ? [
      '  p.kill();p.wait(timeout=10)',
    ] : [
      '  k=ctypes.WinDLL("kernel32",use_last_error=True);k.FreeConsole()',
      '  if not k.AttachConsole(p.pid): raise OSError(ctypes.get_last_error(),"AttachConsole")',
      '  if not k.SetConsoleCtrlHandler(None,True): raise OSError(ctypes.get_last_error(),"SetConsoleCtrlHandler")',
      '  if not k.GenerateConsoleCtrlEvent(1,p.pid): raise OSError(ctypes.get_last_error(),"GenerateConsoleCtrlEvent")',
      '  deadline=time.monotonic()+10',
      `  while not os.path.exists(${JSON.stringify(received)}) and p.poll() is None and time.monotonic()<deadline: time.sleep(0.05)`,
      `  if not os.path.exists(${JSON.stringify(received)}): raise RuntimeError('控制台事件没有交给 mutate')`,
    ]),
    `  open(${JSON.stringify(release)},'w').write('release')`,
    '  output,_=p.communicate(timeout=35)',
    '  print("RESULT=%d"%p.returncode)',
    '  print(output.decode("utf8",errors="replace"))',
    'finally:',
    `  open(${JSON.stringify(release)},'w').write('release')`,
    '  if p.poll() is None:',
    '    try: p.communicate(timeout=35)',
    '    except subprocess.TimeoutExpired: p.kill();p.wait()',
  ].join('\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', controller], {
    cwd: f.repo, env: f.env, encoding: 'utf8', timeout: 75000,
  });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  const marks = path.join(f.home, '.cache', 'mousecrew-mutate');
  if (force && phase === 'restore') {
    assert.notDeepEqual(fs.readFileSync(f.file), original);
    assert.ok(fs.readdirSync(marks).some(name => name.endsWith('.orig')));
    assert.ok(fs.readdirSync(marks).some(name => name.endsWith('.path')));
    const next = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', PYTHON, '-c', 'pass']);
    assert.equal(next.status, 2, next.stdout + next.stderr);
    assert.match(next.stdout + next.stderr, /备份|条子/);
  } else {
    if (!force) assert.match(out.stdout, /RESULT=2/);
    assert.deepEqual(fs.readFileSync(f.file), original);
    assert.deepEqual(fs.existsSync(marks) ? fs.readdirSync(marks) : [], []);
  }
}

test('mutate：Windows 动手前 Ctrl-Break 不碰文件和条子', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 90000 }, (t) => {
  windowsBreakAt(t, 'before');
});

test('mutate：Windows 写回时 Ctrl-Break 等写完再退出', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 90000 }, (t) => {
  windowsBreakAt(t, 'restore');
});

test('mutate：Windows 动手前强收不碰文件和条子', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 90000 }, (t) => {
  windowsBreakAt(t, 'before', true);
});

test('mutate：Windows 写回时强收留备份和条子', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 90000 }, (t) => {
  windowsBreakAt(t, 'restore', true);
});

test('mutate：Windows 自己的控制台组收到 Ctrl-Break 后还原文件', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 90000 }, (t) => {
  const f = fixture(t);
  const original = fs.readFileSync(f.file);
  const ready = path.join(f.tmp, 'break-ready');
  const childCode = `import time;open(${JSON.stringify(ready)},'w').write('ready');time.sleep(30)`;
  const driver = [
    'import ctypes,os,subprocess,sys,time',
    `cmd=[sys.executable,${JSON.stringify(TOOL)},'f.txt','--from','alpha','--to','ALPHA','--timeout','15','--',sys.executable,'-c',${JSON.stringify(childCode)}]`,
    'si=subprocess.STARTUPINFO()',
    'si.dwFlags |= subprocess.STARTF_USESHOWWINDOW',
    'si.wShowWindow=0',
    'p=subprocess.Popen(cmd,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,creationflags=subprocess.CREATE_NEW_CONSOLE|subprocess.CREATE_NEW_PROCESS_GROUP,startupinfo=si)',
    'try:',
    '  deadline=time.monotonic()+12',
    `  while not os.path.exists(${JSON.stringify(ready)}) and p.poll() is None and time.monotonic()<deadline: time.sleep(0.05)`,
    `  if not os.path.exists(${JSON.stringify(ready)}): raise RuntimeError('测试子进程未报到')`,
    '  k=ctypes.WinDLL("kernel32",use_last_error=True)',
    '  k.FreeConsole()',
    '  if not k.AttachConsole(p.pid): raise OSError(ctypes.get_last_error(),"AttachConsole")',
    '  if not k.SetConsoleCtrlHandler(None,True): raise OSError(ctypes.get_last_error(),"SetConsoleCtrlHandler")',
    '  if not k.GenerateConsoleCtrlEvent(1,p.pid): raise OSError(ctypes.get_last_error(),"GenerateConsoleCtrlEvent")',
    '  output,_=p.communicate(timeout=50)',
    '  print("RESULT=%d" % p.returncode)',
    '  print(output.decode("utf8",errors="replace"))',
    'finally:',
    '  if p.poll() is None:',
    '    try: p.communicate(timeout=40)',
    '    except subprocess.TimeoutExpired:',
    '      p.kill()',
    '      p.wait()',
  ].join('\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', driver], {
    cwd: f.repo, env: f.env, encoding: 'utf8', timeout: 80000,
  });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /RESULT=2/);
  assert.deepEqual(fs.readFileSync(f.file), original);
  const marks = path.join(f.home, '.cache', 'mousecrew-mutate');
  assert.deepEqual(fs.existsSync(marks) ? fs.readdirSync(marks) : [], []);
});

test('mutate：Windows 强收后保留条子并阻止下一发', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 60000 }, async (t) => {
  const f = fixture(t, false);
  const original = fs.readFileSync(f.file);
  const ready = path.join(f.tmp, 'ready');
  const release = path.join(f.tmp, 'release');
  const script = [
    'import os,time',
    `open(${JSON.stringify(ready)},"w").write("ready")`,
    `deadline=time.monotonic()+35`,
    `while not os.path.exists(${JSON.stringify(release)}) and time.monotonic()<deadline: time.sleep(0.05)`,
  ].join('\n');
  const args = [...PYTHON_FLAGS, '-B', '-E', TOOL, 'f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', PYTHON, '-c', script];
  const child = spawn(PYTHON, args, { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  t.after(async () => {
    try { fs.writeFileSync(release, 'release'); } catch {}
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    try { await closed; } finally { fs.rmSync(f.tmp, { recursive: true, force: true }); }
  });
  await waitFor(() => fs.existsSync(ready) && fs.readFileSync(f.file, 'utf8').startsWith('ALPHA'), 'mutation did not start');
  child.kill('SIGKILL');
  await once(child, 'exit');
  assert.ok(fs.readFileSync(f.file, 'utf8').startsWith('ALPHA'));
  const blocked = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', PYTHON, '-c', 'pass']);
  assert.equal(blocked.status, 2, blocked.stdout + blocked.stderr);
  assert.match(blocked.stdout, /备份/);
  const marks = path.join(f.home, '.cache', 'mousecrew-mutate');
  const backup = fs.readdirSync(marks).find(name => name.endsWith('.orig'));
  assert.ok(backup, '原字节备份没有留下');
  assert.deepEqual(fs.readFileSync(path.join(marks, backup)), original);
  fs.copyFileSync(path.join(marks, backup), f.file);
  fs.writeFileSync(release, 'release');
  await closed;
  const recovered = run(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', PYTHON, '-c', 'import sys;sys.exit(1)']);
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
  assert.deepEqual(fs.readFileSync(f.file), original);
});

test('mutate：Windows 经 Git Bash 打一发并还原原文件', { skip: process.platform !== 'win32' || PYTHON_SKIP || SHELL_SKIP }, (t) => {
  const f = fixture(t);
  const before = fs.readFileSync(f.file);
  const launcher = path.join(ROOT, 'bin', 'mousecrew-tool');
  const help = spawnSyncInShell(launcher, ['mutate', '--help'], { cwd: f.repo, env: f.env, encoding: 'utf8', timeout: 60000 });
  assert.equal(help.status, 0, help.stderr);
  const bad = spawnSyncInShell(launcher, ['mutate', 'bad'], { cwd: f.repo, env: f.env, encoding: 'utf8', timeout: 60000 });
  assert.equal(bad.status, 2, bad.stdout + bad.stderr);
  const out = spawnSyncInShell(launcher, [
    'mutate', f.file, '--from', 'alpha', '--to', 'ALPHA', '--', PYTHON, '-c', 'import sys; sys.exit(1)',
  ], { cwd: f.repo, env: f.env, encoding: 'utf8', timeout: 60000 });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.deepEqual(fs.readFileSync(f.file), before);
});
