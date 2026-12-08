const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { shellQuote } = require('./shell-quote');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const perms = require('./permission-fixture');
const { readPid } = require('./read-pid');

const ROOT = path.resolve(__dirname, '..');
const TIMEOUT = path.join(ROOT, 'kit', 'tools', 'timeout.py');
const TEST_RUN = path.join(ROOT, 'kit', 'tools', 'test-run.py');
const MUTATE = path.join(ROOT, 'kit', 'tools', 'mutate.py');
const TOOL = path.join(ROOT, 'bin', 'mousecrew-tool');
const { toolPython: PYTHON, spawnPath: PYTHON_PATH, flags: PYTHON_FLAGS, toolSkip: PYTHON_SKIP } = require('./system-python');
const { spawnSyncInShell, skip: SHELL_SKIP } = require('./agent-shell');
const BASE_ENV = { PATH: PYTHON_PATH, LANG: 'en_US.UTF-8' };
const { tmpdir, removeTree, waitFor, envFor } = require('./tool-test-run-windows-helpers');

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// alive() 对僵尸也返回真（没人收尸时 kill 0 照样成功）；收了没、人退没，看进程状态。
function state(pid) {
  const out = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return String(out.stdout || '').trim().slice(0, 1);
}

function running(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  if (!alive(pid)) return false;
  return state(pid) !== 'Z';
}

// 按墙钟等（不是数轮数）：忙的时候一轮 setTimeout 远不止 20ms。
async function waitUntil(check, deadline, message) {
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(message);
}

function run(tool, args, cwd, env = BASE_ENV) {
  return spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', tool, ...args], { cwd, env, encoding: 'utf8' });
}

function git(cwd, args, env) {
  const out = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout.trim();
}

function makeRepo(t, cleanup = true) {
  const tmp = tmpdir(t, 'tool-test-run-repo-', cleanup);
  const repo = path.join(tmp, 'repo');
  const worktree = path.join(tmp, 'worktree');
  fs.mkdirSync(repo);
  const env = {
    ...BASE_ENV,
    HOME: path.join(tmp, 'outer-home'), TMPDIR: path.join(tmp, 'locks'),
    MOUSECREW_TEST_RUN_SLOT_DIR: path.join(tmp, 'slots'),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  };
  fs.mkdirSync(env.HOME);
  fs.mkdirSync(env.TMPDIR);
  fs.mkdirSync(env.MOUSECREW_TEST_RUN_SLOT_DIR);
  if (process.platform === 'win32') {
    Object.assign(env, { USERPROFILE: env.HOME, APPDATA: env.HOME, LOCALAPPDATA: env.HOME,
      TEMP: env.TMPDIR, TMP: env.TMPDIR, SystemRoot: process.env.SystemRoot });
  }
  git(repo, ['init', '-q'], env);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, ['add', '.'], env);
  git(repo, ['commit', '-qm', 'init'], env);
  git(repo, ['worktree', 'add', '-q', '-b', 'other', worktree], env);
  return { tmp, repo, worktree, env };
}

function windowsTreeResults() {
  const source = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})`,
    'from lib.proctree import windows_tree',
    'rows = json.loads(sys.stdin.read())',
    'print(json.dumps([[r["pid"] for r in windows_tree(10, "10000", rows)], windows_tree(10, "9999", rows)]))',
  ].join('\n');
  const rows = [
    { pid: 10, parent: 1, birth: 100, ticks: '10000' },
    { pid: 11, parent: 10, birth: 101, ticks: '10100' },
    { pid: 12, parent: 11, birth: 102, ticks: '10200' },
    { pid: 13, parent: 11, birth: 101, ticks: '10099' },
  ];
  const result = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', source], {
    input: JSON.stringify(rows), encoding: 'utf8', env: BASE_ENV,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('Windows 进程表：比父亲更早出生的无关进程不算子孙', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  assert.deepEqual(windowsTreeResults()[0], [10, 11, 12]);
});

test('Windows 进程表：复用的根号不属于原命令', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  assert.deepEqual(windowsTreeResults()[1], []);
});

test('Windows 收树：持有父句柄，多轮补收新出现的子进程', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const source = [
    'import json,sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})`,
    'import lib.proctree as p',
    'root={"pid":10,"parent":1,"ticks":"100"}',
    'first={"pid":11,"parent":10,"ticks":"110"}',
    'late={"pid":12,"parent":10,"ticks":"120"}',
    'tables=iter([[root,first],[late],[]])',
    'p.windows_processes=lambda: next(tables)',
    'killed=[];closed=[]',
    'class API:',
    '  def OpenProcess(self,flags,inherit,pid):return pid',
    '  def WaitForSingleObject(self,handle,ms):return 0 if handle in killed else 258',
    '  def TerminateProcess(self,handle,code):killed.append(handle);return True',
    '  def CloseHandle(self,handle):closed.append(handle);return True',
    'class Child:',
    '  def poll(self):return 0 if 10 in killed else None',
    '  def kill(self):killed.append(10)',
    '  def wait(self,timeout):return 0',
    'p.windows_api=lambda: API()',
    'p.windows_handle_birth=lambda api,handle: {11:"110",12:"120"}[handle]',
    'count=p.windows_stop_tree(10,Child(),"100")',
    'print(json.dumps({"count":count,"killed":killed,"closed":closed}))',
  ].join('\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', source], { encoding: 'utf8', env: BASE_ENV });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), { count: 3, killed: [11, 10, 12], closed: [11, 12] });
});

test('proctree：传了 child 的直接子进程收 TERM 就死，不白等宽限，退码留在 child 上', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX TERM 宽限语义');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const source = [
    'import json, subprocess, sys, time',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})`,
    'from lib.proctree import stop_tree',
    "child = subprocess.Popen(['sleep', '60'])",
    'try:',
    '    started = time.monotonic()',
    '    stop_tree(child.pid, child=child)',
    '    print(json.dumps({"seconds": time.monotonic() - started, "code": child.returncode}))',
    'finally:',
    '    if child.poll() is None:',
    '        child.kill()',
    '        child.wait()',
  ].join('\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', source], { encoding: 'utf8', env: BASE_ENV, timeout: 20_000 });
  assert.equal(out.status, 0, out.stderr);
  const result = JSON.parse(out.stdout);
  assert.ok(result.seconds < 1.5, `stop_tree 等满了宽限：${result.seconds} 秒`);
  assert.equal(result.code, -15);
});

test('timeout：退出码、起不来、到点收真子孙，参数不对退 2', async (t) => {
  if (process.platform === 'win32') return t.skip('使用 POSIX shell、ps 和进程信号；Windows 另测进程树');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  let out = run(TIMEOUT, ['5', 'sh', '-c', 'exit 7'], tmp);
  assert.equal(out.status, 7);
  out = run(TIMEOUT, ['5', 'no-such-timeout-command'], tmp);
  assert.equal(out.status, 127);
  out = run(TIMEOUT, ['zero', 'true'], tmp);
  assert.equal(out.status, 2);

  const leftoverFile = path.join(tmp, 'leftover.pid');
  const ownExit = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TIMEOUT, '5', 'sh', '-c', `sleep 60 >/dev/null 2>&1 & echo $! > ${shellQuote(leftoverFile)}; exit 3`], {
    cwd: tmp, env: BASE_ENV, stdio: ['ignore', 'pipe', 'pipe'],
  });
  ownExit.stdout.resume();
  ownExit.stderr.resume();
  const ownExitClosed = once(ownExit, 'close');
  let leftoverPid;
  t.after(() => {
    if (leftoverPid && alive(leftoverPid)) process.kill(leftoverPid, 'SIGKILL');
    if (ownExit.exitCode === null && ownExit.signalCode === null) ownExit.kill('SIGKILL');
  });
  await waitFor(() => fs.existsSync(leftoverFile), 'timeout descendant did not start');
  leftoverPid = await readPid(leftoverFile, 'timeout descendant pid never became readable');
  const [ownExitCode] = await ownExitClosed;
  assert.equal(ownExitCode, 3);
  assert.ok(alive(leftoverPid), 'timeout waited for a descendant after the command exited');
  process.kill(leftoverPid, 'SIGTERM');

  const childFile = path.join(tmp, 'child.pid');
  const grandFile = path.join(tmp, 'grand.pid');
  const script = `echo $$ > ${shellQuote(childFile)}; sleep 60 >/dev/null 2>&1 & echo $! > ${shellQuote(grandFile)}; wait`;
  out = run(TIMEOUT, ['1', 'sh', '-c', script], tmp);
  assert.equal(out.status, 124, out.stdout + out.stderr);
  assert.match(out.stderr, /收掉 [23] 个进程/);
  const childPid = await readPid(childFile, 'timeout child pid never became readable');
  const grandPid = await readPid(grandFile, 'timeout grandchild pid never became readable');
  await waitFor(() => !alive(childPid) && !alive(grandPid), 'timeout left descendants alive');

  const fallbackFile = path.join(tmp, 'fallback.pid');
  out = run(TIMEOUT, ['1', '/bin/sh', '-c', `echo $$ > ${shellQuote(fallbackFile)}; exec /bin/sleep 60`], tmp, { PATH: '/missing' });
  assert.equal(out.status, 124, out.stdout + out.stderr);
  assert.match(out.stderr, /收掉 1 个进程/);
  const fallbackPid = await readPid(fallbackFile, 'timeout fallback root pid never became readable');
  await waitFor(() => !alive(fallbackPid), 'timeout left the root command alive when ps was unavailable');
});

test('timeout：TERM 不退时宽限两秒后 KILL', { timeout: 10_000 }, async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX TERM 和 KILL 宽限语义');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const stubbornFile = path.join(tmp, 'stubborn.pid');
  const stubbornScript = `import os,signal,time; open(${JSON.stringify(stubbornFile)},'w').write(str(os.getpid())+'\\n'); signal.signal(signal.SIGTERM,lambda *_:None); time.sleep(60)`;
  const started = Date.now();
  const wrapper = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TIMEOUT, '1', PYTHON, '-c', stubbornScript], {
    cwd: tmp, env: BASE_ENV, stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitFor(() => fs.existsSync(stubbornFile), 'TERM-ignoring command did not start');
  const stubbornPid = await readPid(stubbornFile, 'TERM-ignoring command pid never became readable');
  t.after(() => {
    if (alive(stubbornPid)) process.kill(stubbornPid, 'SIGKILL');
    if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill('SIGKILL');
  });
  await waitFor(() => wrapper.exitCode !== null || wrapper.signalCode !== null,
    'timeout did not KILL the TERM-ignoring command', 250);
  assert.equal(wrapper.exitCode, 124);
  assert.ok(Date.now() - started >= 2500, 'timeout skipped the TERM grace before KILL');
  assert.ok(!alive(stubbornPid));
});

test('timeout：不新建进程组；包装器单独收到 TERM 会转给整棵树', { timeout: 15_000 }, async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX 进程组和 TERM 语义');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const groupedPidFile = path.join(tmp, 'grouped.pid');
  let wrapper = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TIMEOUT, '60', 'sh', '-c', `echo $$ > ${shellQuote(groupedPidFile)}; exec sleep 60`], {
    cwd: tmp, env: BASE_ENV, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitFor(() => fs.existsSync(groupedPidFile), 'grouped child did not start');
  const groupedPid = await readPid(groupedPidFile, 'grouped child pid never became readable');
  const groupedWrapper = wrapper;
  t.after(() => {
    if (alive(groupedPid)) process.kill(groupedPid, 'SIGTERM');
    if (groupedWrapper.exitCode === null && groupedWrapper.signalCode === null) groupedWrapper.kill('SIGKILL');
  });
  process.kill(-wrapper.pid, 'SIGKILL');
  await waitFor(() => groupedWrapper.exitCode !== null || groupedWrapper.signalCode !== null,
    'wrapper escaped its inherited process group');
  await waitFor(() => !alive(groupedPid), 'command escaped wrapper process group');

  const childFile = path.join(tmp, 'term-child.pid');
  const grandFile = path.join(tmp, 'term-grand.pid');
  wrapper = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TIMEOUT, '60', 'sh', '-c', `echo $$ > ${shellQuote(childFile)}; sleep 60 & echo $! > ${shellQuote(grandFile)}; wait`], {
    cwd: tmp, env: BASE_ENV, stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitFor(() => fs.existsSync(grandFile), 'TERM fixture did not start');
  const childPid = await readPid(childFile, 'TERM fixture child pid never became readable');
  const grandPid = await readPid(grandFile, 'TERM fixture grandchild pid never became readable');
  wrapper.kill('SIGTERM');
  const [code] = await once(wrapper, 'close');
  assert.equal(code, 143);
  await waitFor(() => !alive(childPid) && !alive(grandPid), 'TERM forwarding left descendants alive');
});

test('test-run：只传白名单环境、假家和 real-home，日志也不留编造的钥匙', (t) => {
  if (process.platform === 'win32') return t.skip('夹具使用 POSIX shell 和环境；Windows 假家另测');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const outerHome = path.join(tmp, 'outer-home');
  fs.mkdirSync(outerHome);
  const env = {
    PATH: '/chosen/bin:/usr/bin:/bin', LANG: 'C', HOME: outerHome, TMPDIR: path.join(tmp, 'outer-tmp'),
    MOUSECREW_TEST_RUN_SLOT_DIR: path.join(tmp, 'slots'),
    FAKE_KEY_SAMPLE: 'leak-one', MOUSECREW_TOKEN: 'leak-two', UNRELATED: 'leak-three',
  };
  fs.mkdirSync(env.TMPDIR);
  const script = [
    'import json, os',
    'p=os.path.join(os.environ["HOME"], "probe")',
    'open(p,"w").write("ok")',
    'print(json.dumps({"fake":os.environ.get("FAKE_KEY_SAMPLE","无"),"token":os.environ.get("MOUSECREW_TOKEN","无"),"other":os.environ.get("UNRELATED","无"),"home":os.environ["HOME"],"cffixed":os.environ.get("CFFIXED_USER_HOME","无"),"tmp":os.environ["TMPDIR"],"path":os.environ["PATH"],"ccd":os.environ.get("CLAUDE_CONFIG_DIR","无"),"probe":p,"nice":os.getpriority(os.PRIO_PROCESS,0)},ensure_ascii=False))',
  ].join(';');
  let out = run(TEST_RUN, ['--secs', '10', '--', PYTHON, '-c', script], tmp, env);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /"fake": "无"/);
  assert.match(out.stdout, /"token": "无"/);
  assert.match(out.stdout, /"other": "无"/);
  assert.doesNotMatch(out.stdout, /leak-one|leak-two|leak-three/);
  assert.ok(!out.stdout.includes(`"home": "${outerHome}"`), out.stdout);
  const payload = JSON.parse(out.stdout.split('\n').find(line => line.startsWith('{"fake"')));
  assert.notEqual(payload.tmp, env.TMPDIR);
  assert.equal(payload.cffixed, process.platform === 'darwin' ? payload.home : '无');
  assert.match(payload.tmp, /mousecrew-test-run-.+\/tmp$/);
  // PATH 最前面是现场的假 claude 目录，调用方给的跟在后面；CLAUDE_CONFIG_DIR 指现场空目录
  const sceneRoot = path.dirname(payload.tmp);
  assert.equal(payload.path, `${sceneRoot}/bin:/chosen/bin:/usr/bin:/bin`);
  assert.equal(payload.ccd, `${sceneRoot}/claude`);
  const parentNice = os.getPriority(0);
  if (parentNice < 19) assert.ok(payload.nice > parentNice, `child nice ${payload.nice} did not exceed parent ${parentNice}`);
  else assert.ok(payload.nice >= parentNice, `child nice ${payload.nice} was below parent ${parentNice}`);
  const logPath = out.stdout.match(/▶ 日志：(.+)/)[1].trim();
  assert.ok(fs.existsSync(logPath));
  assert.doesNotMatch(fs.readFileSync(logPath, 'utf8'), /leak-one|leak-two|leak-three/);

  out = run(TEST_RUN, ['--real-home', '--', PYTHON, '-c', 'import os; print(os.environ["HOME"]); print("cffixed=" + os.environ.get("CFFIXED_USER_HOME", "无")); print("ccd=" + os.environ.get("CLAUDE_CONFIG_DIR", "无")); print("path=" + os.environ["PATH"])'], tmp, env);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, new RegExp(outerHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(out.stdout, /--real-home/);
  assert.match(out.stdout, /cffixed=无/);
  // --real-home 不加假 claude 那两样：PATH 照旧是调用方的，CLAUDE_CONFIG_DIR 不设
  assert.match(out.stdout, /ccd=无/);
  assert.match(out.stdout, /path=\/chosen\/bin:\/usr\/bin:\/bin/);
});

test('test-run：调用方的 TMPDIR 经过软链时，命令拿到的假家和 TMPDIR 都是真实路径', (t) => {
  if (process.platform === 'win32') return t.skip('夹具使用 POSIX 软链和环境');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const real = path.join(tmp, 'real-tmp');
  const link = path.join(tmp, 'link-tmp');
  fs.mkdirSync(real);
  fs.symlinkSync(real, link);
  const env = {
    PATH: '/usr/bin:/bin', LANG: 'C', HOME: path.join(tmp, 'outer-home'), TMPDIR: link,
    MOUSECREW_TEST_RUN_SLOT_DIR: path.join(tmp, 'slots'),
  };
  fs.mkdirSync(env.HOME);
  const script = 'import json, os; h, d = os.environ["HOME"], os.environ["TMPDIR"]; '
    + 'print(json.dumps({"home": h, "tmp": d, "realHome": os.path.realpath(h), "realTmp": os.path.realpath(d)}))';
  const out = run(TEST_RUN, ['--secs', '10', '--', PYTHON, '-c', script], tmp, env);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  const payload = JSON.parse(out.stdout.split('\n').find(line => line.startsWith('{"home"')));
  assert.equal(payload.realTmp, payload.tmp);
  assert.equal(payload.realHome, payload.home);
  assert.ok(payload.tmp.startsWith(fs.realpathSync(real) + path.sep), payload.tmp);
});

test('test-run：命令优先级低于包装器', { timeout: 60_000 }, async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX nice 进程优先级');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  if (!fs.existsSync('/bin/ps')) return t.skip('system process tools unavailable');
  const tmp = tmpdir(t);
  const priorityProbe = [
    'import importlib.util, os, sys',
    'path = sys.argv[1]',
    'sys.path.insert(0, os.path.dirname(path))',
    "spec = importlib.util.spec_from_file_location('candidate_test_run', path)",
    'module = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    'seen = []',
    'module.os.nice = lambda value: seen.append(value)',
    'module.lowered_priority()',
    'print(seen[0])',
  ].join('; ');
  const probe = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', priorityProbe, TEST_RUN], {
    cwd: tmp, env: BASE_ENV, encoding: 'utf8',
  });
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout.trim(), '15');
  const niceFile = path.join(tmp, 'nice.txt');
  const pidFile = path.join(tmp, 'nice.pid');
  const release = path.join(tmp, 'nice.release');
  // nice 先写完关上，再写 pid：读出 pid 时 nice 那份一定已经写完。读完包装器的 nice 才放命令退。
  const script = [
    'import os,time',
    `open(${JSON.stringify(niceFile)},'w').write(str(os.getpriority(os.PRIO_PROCESS,0)))`,
    `open(${JSON.stringify(pidFile)},'w').write(str(os.getpid())+'\\n')`,
    'end=time.monotonic()+50',
    `while not os.path.exists(${JSON.stringify(release)}) and time.monotonic()<end: time.sleep(0.01)`,
  ].join('\n');
  const wrapper = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--secs', '55', '--', PYTHON, '-c', script], {
    cwd: tmp, env: envFor(tmp), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childPid;
  t.after(() => {
    if (childPid && alive(childPid)) process.kill(childPid, 'SIGKILL');
    if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill('SIGKILL');
  });
  await waitFor(() => fs.existsSync(pidFile), 'low-priority command did not start');
  childPid = await readPid(pidFile, 'low-priority command pid never became readable');
  const ps = spawnSync('/bin/ps', ['-o', 'nice=', '-p', String(wrapper.pid)], { cwd: tmp, env: BASE_ENV, encoding: 'utf8' });
  assert.equal(ps.status, 0, ps.stderr);
  const wrapperNice = Number(ps.stdout.trim());
  const childNice = Number(fs.readFileSync(niceFile, 'utf8'));
  if (wrapperNice < 19) assert.ok(childNice > wrapperNice, `child nice ${childNice} did not exceed wrapper ${wrapperNice}`);
  else assert.ok(childNice >= wrapperNice, `child nice ${childNice} was below wrapper ${wrapperNice}`);
  fs.writeFileSync(release, 'release');
  const [code] = await once(wrapper, 'close');
  assert.equal(code, 0);
});

test('test-run：汇总认 node、vitest/jest、pytest、go、cargo、vite；认不出不编', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const lines = [
    'ℹ tests 3', 'Test Files  1 passed (1)', 'Tests  3 passed (3)', 'Ran all test suites.',
    '================ 2 passed, 1 skipped in 0.10s ================', 'ok  example/pkg  0.123s',
    'test result: ok. 3 passed; 0 failed; 0 ignored', '✓ built in 123ms',
  ];
  let out = run(TEST_RUN, ['--', PYTHON, '-X', 'utf8', '-c', `print(${JSON.stringify(lines.join('\n'))})`], tmp, envFor(tmp));
  assert.equal(out.status, 0, out.stderr);
  for (const line of lines) assert.ok(out.stdout.includes(line), line);
  assert.doesNotMatch(out.stdout, /没认出汇总行/);
  out = run(TEST_RUN, ['--', PYTHON, '-c', 'print("plain-output")'], tmp, envFor(tmp));
  assert.equal(out.status, 0);
  assert.match(out.stdout, /（没认出汇总行，去日志里找）/);
});

test('test-run：日志开头记测的版本（干净、有没提交的改动、不在 git 仓里）', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const repo = tmpdir(t);
  const env = { ...envFor(repo), GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  git(repo, ['init', '-q', '-b', 'main'], env);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'x'], env);
  const head = git(repo, ['rev-parse', 'HEAD'], env);
  const scratch = tmpdir(t);  // test-run 的现场目录建在 TMPDIR 里，放仓外，免得算成没提交的文件
  let out = run(TEST_RUN, ['--', PYTHON, '-c', 'print("hi")'], repo, envFor(scratch));
  assert.equal(out.status, 0, out.stderr);
  assert.ok(out.stdout.includes(`▶ 测的版本：${head}（main）· 没提交的改动：无`), out.stdout);
  assert.doesNotMatch(out.stdout, /不能当交审证据/);
  fs.writeFileSync(path.join(repo, 'new.txt'), 'x');
  out = run(TEST_RUN, ['--', PYTHON, '-c', 'print("hi")'], repo, envFor(scratch));
  assert.ok(out.stdout.includes(`▶ 测的版本：${head}（main）· 没提交的改动：1 个文件`), out.stdout);
  const warning = '⚠️ 这份测的树有 1 个没提交的文件，不能当交审证据：先提交，再在干净的树上重跑';
  assert.ok(out.stdout.includes(`（没认出汇总行，去日志里找）\n${warning}\n▶ 日志：`), out.stdout);
  assert.ok(fs.readFileSync(out.stdout.match(/▶ 日志：(.+)/)[1].trim(), 'utf8').includes(warning));
  const plain = tmpdir(t);
  out = run(TEST_RUN, ['--', PYTHON, '-c', 'print("hi")'], plain, envFor(plain));
  assert.ok(out.stdout.includes('▶ 测的版本：不在 git 仓里'), out.stdout);
  assert.doesNotMatch(out.stdout, /不能当交审证据/);
});

test('test-run：自身到点也收真子孙；命令不存在退 127', async (t) => {
  if (process.platform === 'win32') return t.skip('夹具依赖 POSIX shell、ps 和进程信号');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const env = envFor(tmp);
  let out = run(TEST_RUN, ['--', 'sh', '-c', 'exit 5'], tmp, env);
  assert.equal(out.status, 5, out.stdout + out.stderr);

  const leftoverFile = path.join(tmp, 'run-leftover.pid');
  const ownExit = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', 'sh', '-c', `sleep 60 >/dev/null 2>&1 & echo $! > ${shellQuote(leftoverFile)}; exit 3`], {
    cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  ownExit.stdout.resume();
  ownExit.stderr.resume();
  const ownExitClosed = once(ownExit, 'close');
  let leftoverPid;
  t.after(() => {
    if (leftoverPid && alive(leftoverPid)) process.kill(leftoverPid, 'SIGKILL');
    if (ownExit.exitCode === null && ownExit.signalCode === null) ownExit.kill('SIGKILL');
  });
  await waitFor(() => fs.existsSync(leftoverFile), 'test-run descendant did not start');
  leftoverPid = await readPid(leftoverFile, 'test-run descendant pid never became readable');
  const [ownExitCode] = await ownExitClosed;
  assert.equal(ownExitCode, 3);
  assert.ok(alive(leftoverPid), 'test-run waited for a descendant after the command exited');
  process.kill(leftoverPid, 'SIGTERM');

  const childFile = path.join(tmp, 'run-child.pid');
  const grandFile = path.join(tmp, 'run-grand.pid');
  const script = `echo $$ > ${shellQuote(childFile)}; sleep 60 >/dev/null 2>&1 & echo $! > ${shellQuote(grandFile)}; wait`;
  out = run(TEST_RUN, ['--secs', '1', '--', 'sh', '-c', script], tmp, env);
  assert.equal(out.status, 124, out.stdout + out.stderr);
  assert.match(out.stderr, /收掉 [23] 个进程/);
  const childPid = await readPid(childFile, 'test-run child pid never became readable');
  const grandPid = await readPid(grandFile, 'test-run grandchild pid never became readable');
  await waitFor(() => !alive(childPid) && !alive(grandPid), 'test-run left descendants alive');
  out = run(TEST_RUN, ['--', 'no-such-test-run-command'], tmp, env);
  assert.equal(out.status, 127);
});

test('test-run：到点收树时命令收 TERM 就退，不再多等宽限', { timeout: 30_000 }, async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX TERM 宽限语义');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const childFile = path.join(tmp, 'term-quick.pid');
  // 写成 G""O：test-run 会把命令原文打出来，原文里不能有 GO
  const wrapper = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--secs', '1', '--', 'sh', '-c',
    `echo $$ > ${shellQuote(childFile)}; echo G""O; exec sleep 60`], { cwd: tmp, env: envFor(tmp), stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(wrapper, 'close');
  let stdout = '';
  let stderr = '';
  let goAt = null;
  wrapper.stdout.on('data', chunk => {
    stdout += chunk;
    if (goAt === null && /^GO$/m.test(stdout)) goAt = Date.now();
  });
  wrapper.stderr.on('data', chunk => { stderr += chunk; });
  let childPid;
  t.after(() => {
    if (childPid && alive(childPid)) process.kill(childPid, 'SIGKILL');
    if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill('SIGKILL');
  });
  const [code] = await closed;
  const exitedAt = Date.now();
  if (fs.existsSync(childFile)) childPid = await readPid(childFile, 'term-quick child pid never became readable');
  assert.ok(goAt !== null, stdout + stderr);
  assert.ok(exitedAt - goAt < 2200, `从 GO 到 test-run 退出用了 ${exitedAt - goAt} 毫秒：${stderr}`);
  assert.equal(code, 124, stdout + stderr);
});

test('test-run：持续输出不饿死限时，到点退 124 并保留已有输出', { timeout: 30_000 }, async (t) => {
  if (process.platform === 'win32') return t.skip('夹具依赖 POSIX shell 和进程信号');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const env = envFor(tmp);
  const childFile = path.join(tmp, 'deadline-child.pid');
  const writerFile = path.join(tmp, 'deadline-writer.pid');
  const tempFile = path.join(tmp, 'deadline-tmpdir');
  const script = [
    `echo $$ > ${shellQuote(childFile)}`,
    `printf '%s' "$TMPDIR" > ${shellQuote(tempFile)}`,
    'line=deadline-live',
    'yes "$line-line" &',
    'writer=$!',
    `echo $writer > ${shellQuote(writerFile)}`,
    'sleep 30',
    'kill $writer',
    'wait $writer',
  ].join('\n');
  assert.equal(script.includes('deadline-live-line'), false, 'test-run echoes the command, so the streamed line must not be spelled out in it');
  const started = Date.now();
  const wrapper = spawn(TOOL, ['test-run', '--secs', '4', '--', 'sh', '-c', script], {
    cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childPid;
  let writerPid;
  let sawLine = false;
  let stderr = '';
  wrapper.stdout.on('data', chunk => { if (chunk.includes('deadline-live-line')) sawLine = true; });
  wrapper.stderr.on('data', chunk => { stderr += chunk; });
  t.after(() => {
    if (writerPid && alive(writerPid)) process.kill(writerPid, 'SIGKILL');
    if (childPid && alive(childPid)) process.kill(childPid, 'SIGKILL');
    if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill('SIGKILL');
  });
  await waitUntil(() => fs.existsSync(childFile), started + 15_000, 'continuous-output command never started');
  const commandStartedAt = Date.now();
  await waitUntil(() => fs.existsSync(writerFile) && fs.existsSync(tempFile) && sawLine,
    commandStartedAt + 8000, 'continuous-output command did not stream before the deadline');
  childPid = await readPid(childFile, 'continuous-output child pid never became readable');
  writerPid = await readPid(writerFile, 'continuous-output writer pid never became readable');
  const logPath = path.join(path.dirname(fs.readFileSync(tempFile, 'utf8')), 'run.log');
  await waitFor(() => fs.existsSync(logPath) && fs.readFileSync(logPath, 'utf8').includes('deadline-live-line'),
    'continuous output did not reach run.log before the deadline');
  const [code] = await once(wrapper, 'close');
  assert.equal(code, 124, stderr);
  // 命令自己要睡 30 秒才收尾：从命令起来算 11 秒内退 124，只能是 4 秒的限时生效了。
  assert.ok(Date.now() - commandStartedAt < 11000, 'continuous output delayed the four-second deadline');
  assert.match(stderr, /到了 4 秒/);
  await waitUntil(() => !running(childPid) && !running(writerPid), commandStartedAt + 12000,
    'continuous-output command tree survived the deadline');
  assert.match(fs.readFileSync(logPath, 'utf8'), /deadline-live-line/);
});

test('test-run：输出实时落窗落日志；整组杀和单独 TERM 都不留命令树', { timeout: 60_000 }, async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX 进程组和 TERM 语义');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const env = envFor(tmp);
  const childFile = path.join(tmp, 'live-child.pid');
  const grandFile = path.join(tmp, 'live-grand.pid');
  const tempFile = path.join(tmp, 'live-tmpdir');
  const marker = 'line-before-kill';
  const secret = `sk-${'a'.repeat(24)}`;
  const script = [
    'import os, subprocess',
    `open(${JSON.stringify(childFile)},'w').write(str(os.getpid())+'\\n')`,
    `open(${JSON.stringify(tempFile)},'w').write(os.environ['TMPDIR'])`,
    "grand=subprocess.Popen(['sleep','60'])",
    `open(${JSON.stringify(grandFile)},'w').write(str(grand.pid)+'\\n')`,
    "print('line-'+'before-'+'kill',flush=True)",
    "print('sk-'+'a'*24,flush=True)",
    'grand.wait()',
  ].join(';');
  const grouped = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--secs', '60', '--', PYTHON, '-c', script], {
    cwd: tmp, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let groupedOut = '';
  grouped.stdout.on('data', chunk => { groupedOut += chunk; });
  grouped.stderr.on('data', chunk => { groupedOut += chunk; });
  t.after(() => {
    try { process.kill(-grouped.pid, 'SIGKILL'); } catch {}
  });
  await waitFor(() => fs.existsSync(grandFile) && groupedOut.includes(marker), 'test-run did not stream child output');
  assert.match(groupedOut, /▶ 命令原文/);
  await waitFor(() => groupedOut.includes('<隐去>'), 'test-run did not stream masked child output');
  assert.match(groupedOut, /<隐去>/);
  assert.doesNotMatch(groupedOut, new RegExp(secret));
  const logPath = path.join(path.dirname(fs.readFileSync(tempFile, 'utf8').trim()), 'run.log');
  await waitFor(() => fs.readFileSync(logPath, 'utf8').includes(marker), 'test-run did not flush child output to run.log');
  await waitFor(() => fs.readFileSync(logPath, 'utf8').includes('<隐去>'), 'test-run did not flush masked child output to run.log');
  const runningLog = fs.readFileSync(logPath, 'utf8');
  assert.match(runningLog, /<隐去>/);
  assert.doesNotMatch(runningLog, new RegExp(secret));
  const groupedChild = await readPid(childFile, 'grouped test-run child pid never became readable');
  const groupedGrand = await readPid(grandFile, 'grouped test-run grandchild pid never became readable');
  const groupedClosed = once(grouped, 'close');
  process.kill(-grouped.pid, 'SIGKILL');
  await groupedClosed;
  await waitFor(() => !alive(groupedChild) && !alive(groupedGrand), 'group kill left test-run descendants alive');

  const termChildFile = path.join(tmp, 'term-run-child.pid');
  const termGrandFile = path.join(tmp, 'term-run-grand.pid');
  const termScript = `echo $$ > ${shellQuote(termChildFile)}; sleep 60 & echo $! > ${shellQuote(termGrandFile)}; wait`;
  const term = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--secs', '60', '--', 'sh', '-c', termScript], {
    cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  term.stdout.resume();
  term.stderr.resume();
  await waitFor(() => fs.existsSync(termGrandFile), 'TERM test-run fixture did not start');
  const termChild = await readPid(termChildFile, 'TERM test-run child pid never became readable');
  const termGrand = await readPid(termGrandFile, 'TERM test-run grandchild pid never became readable');
  t.after(() => {
    if (alive(termChild)) process.kill(termChild, 'SIGKILL');
    if (alive(termGrand)) process.kill(termGrand, 'SIGKILL');
    if (term.exitCode === null && term.signalCode === null) term.kill('SIGKILL');
  });
  term.kill('SIGTERM');
  const [termCode] = await once(term, 'close');
  assert.equal(termCode, 143);
  await waitFor(() => !alive(termChild) && !alive(termGrand), 'test-run TERM left descendants alive');
});

test('test-run：同仓两棵 worktree 的同命令排队，不同命令不排', { timeout: 20_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const f = makeRepo(t, false);
  const budgetScript = [
    'import os,time',
    'open("started","w").write(str(os.getpid()))',
    'while os.path.exists("hold"): time.sleep(0.01)',
  ].join('\n');
  const budgetArgs = [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', budgetScript];
  const boundedBudgetArgs = [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--secs', '3', '--', PYTHON, '-c', budgetScript];
  let first;
  let second;
  let slow;
  let firstClosed;
  let secondClosed;
  let slowClosed;
  const budgetHold = path.join(f.repo, 'hold');
  const slowStarted = path.join(f.repo, 'slow-started');
  const slowRelease = path.join(f.repo, 'slow-release');
  t.after(async () => {
    for (const child of [first, second, slow]) {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    fs.rmSync(budgetHold, { force: true });
    for (const file of [path.join(f.repo, 'release'), path.join(f.worktree, 'release'), slowRelease]) {
      try { fs.writeFileSync(file, 'release'); } catch {}
    }
    await Promise.allSettled([firstClosed, secondClosed, slowClosed].filter(Boolean));
    await removeTree(f.tmp);
  });

  fs.writeFileSync(budgetHold, 'hold');
  first = spawn(PYTHON, budgetArgs, { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  firstClosed = once(first, 'close');
  await waitFor(() => fs.existsSync(path.join(f.repo, 'started')), 'first queued command did not start');
  second = spawn(PYTHON, boundedBudgetArgs, { cwd: f.worktree, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let secondOut = '';
  second.stdout.on('data', chunk => { secondOut += chunk; });
  second.stderr.on('data', chunk => { secondOut += chunk; });
  secondClosed = once(second, 'close');
  await waitFor(() => secondOut.includes('排队（'), 'second command did not report queueing');
  assert.ok(!fs.existsSync(path.join(f.worktree, 'started')));
  await new Promise(resolve => setTimeout(resolve, 4000));
  assert.ok(!fs.existsSync(path.join(f.worktree, 'started')));
  fs.rmSync(budgetHold);
  const [firstCode] = await firstClosed;
  assert.equal(firstCode, 0);
  const [secondCode] = await secondClosed;
  assert.equal(secondCode, 0, secondOut);
  assert.ok(fs.existsSync(path.join(f.worktree, 'started')));
  assert.doesNotMatch(secondOut, /到了 .* 秒，收掉/);

  const slowScript = [
    'import os,time',
    `open(${JSON.stringify(slowStarted)},'w').write(str(os.getpid()))`,
    `while not os.path.exists(${JSON.stringify(slowRelease)}): time.sleep(0.01)`,
  ].join('\n');
  slow = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', slowScript], {
    cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  slowClosed = once(slow, 'close');
  await waitFor(() => fs.existsSync(slowStarted), 'different-command holder did not start');
  const quick = run(TEST_RUN, ['--', PYTHON, '-c', 'pass'], f.worktree, f.env);
  assert.equal(quick.status, 0, quick.stderr);
  assert.equal(slow.exitCode, null, 'different command waited for the holder');
  assert.equal(slow.signalCode, null, 'different command waited for the holder');
  fs.writeFileSync(slowRelease, 'release');
  const [slowCode] = await slowClosed;
  assert.equal(slowCode, 0);
});

test('test-run：排队中按组杀或单独 TERM 都立即退出且不启动命令', { timeout: 60_000 }, async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX 进程组和 TERM 语义');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const f = makeRepo(t);
  const longScript = 'import os,time; open("running","w").write(str(os.getpid())); time.sleep(60)';
  const args = [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', longScript];
  const holder = spawn(PYTHON, args, { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  await waitFor(() => fs.existsSync(path.join(f.repo, 'running')), 'queue holder did not start');

  const grouped = spawn(PYTHON, args, { cwd: f.worktree, env: f.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const termed = spawn(PYTHON, args, { cwd: f.worktree, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let groupedOut = '';
  let termedOut = '';
  grouped.stdout.on('data', chunk => { groupedOut += chunk; });
  grouped.stderr.on('data', chunk => { groupedOut += chunk; });
  termed.stdout.on('data', chunk => { termedOut += chunk; });
  termed.stderr.on('data', chunk => { termedOut += chunk; });
  await waitFor(() => groupedOut.includes('排队（') && termedOut.includes('排队（'), 'queued wrappers did not report before exit');
  assert.ok(!fs.existsSync(path.join(f.worktree, 'running')));

  const groupedClosed = once(grouped, 'close');
  process.kill(-grouped.pid, 'SIGKILL');
  const [, groupedSignal] = await groupedClosed;
  assert.equal(groupedSignal, 'SIGKILL');
  termed.kill('SIGTERM');
  const [, termedSignal] = await once(termed, 'close');
  assert.equal(termedSignal, 'SIGTERM');
  assert.ok(!fs.existsSync(path.join(f.worktree, 'running')));
  assert.ok(holder.exitCode === null && holder.signalCode === null);

  holder.kill('SIGTERM');
  await once(holder, 'close');
});

test('test-run：锁随 kill -9 释放，下一份接上；help 在最小 PATH 下可用', { timeout: 15_000 }, async (t) => {
  if (process.platform === 'win32') return t.skip('夹具依赖 POSIX kill -9 与进程探活');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const f = makeRepo(t);
  const longScript = 'import os,time; open("running","w").write(str(os.getpid())+"\\n"); time.sleep(60)';
  const args = [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', longScript];
  const first = spawn(PYTHON, args, { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  await waitFor(() => fs.existsSync(path.join(f.repo, 'running')), 'first long command did not start');
  const escapedPid = await readPid(path.join(f.repo, 'running'), 'first long command pid never became readable');
  const second = spawn(PYTHON, args, { cwd: f.worktree, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let secondOut = '';
  second.stdout.on('data', chunk => { secondOut += chunk; });
  second.stderr.on('data', chunk => { secondOut += chunk; });
  await waitFor(() => secondOut.includes('排队（'), 'second command did not report queueing');
  assert.ok(!fs.existsSync(path.join(f.worktree, 'running')));
  first.kill('SIGKILL');
  await once(first, 'close');
  await waitFor(() => secondOut.includes('排到了') && fs.existsSync(path.join(f.worktree, 'running')), 'second command did not acquire released lock');
  if (alive(escapedPid)) process.kill(escapedPid, 'SIGTERM');
  second.kill('SIGTERM');
  const [code] = await once(second, 'close');
  assert.equal(code, 143);
  assert.match(secondOut, /排队（/);
  assert.match(secondOut, /排到了/);

  const help = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--help'], { encoding: 'utf8', env: { PATH: PYTHON_PATH } });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--real-home/);
  assert.doesNotMatch(help.stdout, /家里/);
  const timeoutHelp = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TIMEOUT, '--help'], { encoding: 'utf8', env: { PATH: PYTHON_PATH } });
  assert.equal(timeoutHelp.status, 0, timeoutHelp.stderr);
});

function makeRepos(t, count, cleanup = true) {
  const tmp = tmpdir(t, 'tool-test-run-repos-', cleanup);
  const env = {
    ...BASE_ENV,
    HOME: path.join(tmp, 'outer-home'), TMPDIR: path.join(tmp, 'locks'),
    MOUSECREW_TEST_RUN_SLOT_DIR: path.join(tmp, 'slots'),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  };
  fs.mkdirSync(env.HOME);
  fs.mkdirSync(env.TMPDIR);
  fs.mkdirSync(env.MOUSECREW_TEST_RUN_SLOT_DIR);
  if (process.platform === 'win32') {
    Object.assign(env, { USERPROFILE: env.HOME, APPDATA: env.HOME, LOCALAPPDATA: env.HOME,
      TEMP: env.TMPDIR, TMP: env.TMPDIR, SystemRoot: process.env.SystemRoot });
  }
  const repos = [];
  for (let i = 0; i < count; i += 1) {
    const repo = path.join(tmp, `repo-${i}`);
    fs.mkdirSync(repo);
    git(repo, ['init', '-q'], env);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    git(repo, ['add', '.'], env);
    git(repo, ['commit', '-qm', 'init'], env);
    repos.push(repo);
  }
  return { tmp, env, repos };
}

test('test-run：整台机器同时最多跑两份，第三份排队，放掉一份才接上', { timeout: 30_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { tmp, env, repos } = makeRepos(t, 3, false);
  const scriptFor = (hold, marker) => [
    'import os,time',
    `open(${JSON.stringify(marker)},'w').write(str(os.getpid()))`,
    `while not os.path.exists(${JSON.stringify(hold)}): time.sleep(0.01)`,
  ].join('\n');
  const closed = [];
  const runAt = (repo, hold, marker, extraEnv = {}) => {
    const temp = fs.mkdtempSync(path.join(tmp, 'temp-'));
    const childEnv = { ...env, TMPDIR: temp, ...(process.platform === 'win32' ? { TEMP: temp, TMP: temp } : {}), ...extraEnv };
    const child = spawn(
      PYTHON,
      [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', scriptFor(hold, marker)],
      { cwd: repo, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    closed.push(once(child, 'close').then(([code]) => code));
    return child;
  };
  const holdA = path.join(repos[0], 'release-a');
  const holdB = path.join(repos[1], 'release-b');
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    for (const file of [holdA, holdB, path.join(repos[2], 'release-c')]) {
      try { fs.writeFileSync(file, 'release'); } catch {}
    }
    await Promise.allSettled(closed);
    await removeTree(tmp);
  });

  // 三份各一个 TMPDIR、同一个 MOUSECREW_TEST_RUN_SLOT_DIR：名额不跟 TMPDIR 走才抢得到同一组
  children.push(runAt(repos[0], holdA, path.join(repos[0], 'started'), { RUN_TAG: 'a' }));
  children.push(runAt(repos[1], holdB, path.join(repos[1], 'started'), { RUN_TAG: 'b' }));
  await waitFor(
    () => fs.existsSync(path.join(repos[0], 'started')) && fs.existsSync(path.join(repos[1], 'started')),
    'first two commands did not both start',
    400,
  );

  const third = runAt(repos[2], path.join(repos[2], 'release-c'), path.join(repos[2], 'started'), { RUN_TAG: 'c' });
  children.push(third);
  let thirdOut = '';
  third.stdout.on('data', chunk => { thirdOut += chunk; });
  third.stderr.on('data', chunk => { thirdOut += chunk; });
  await waitFor(() => thirdOut.includes('排队（'), 'third command did not report queueing');
  await new Promise(resolve => setTimeout(resolve, 2000));
  assert.ok(!fs.existsSync(path.join(repos[2], 'started')), 'third command started before a slot freed');

  fs.writeFileSync(holdA, 'release');
  await waitFor(
    () => thirdOut.includes('排到了') && fs.existsSync(path.join(repos[2], 'started')),
    'third command did not acquire a freed slot',
    400,
  );
  fs.writeFileSync(path.join(repos[2], 'release-c'), 'release');
  fs.writeFileSync(holdB, 'release');
  const codes = await Promise.all(closed);
  assert.deepEqual(codes, [0, 0, 0], thirdOut);
});

test('test-run：同命令排队不占名额，不同仓的命令照跑', { timeout: 30_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { tmp, env, repos } = makeRepos(t, 2, false);
  const holdScript = (release, marker) => [
    'import os,time',
    `open(${JSON.stringify(marker)},'w').write(str(os.getpid()))`,
    `while not os.path.exists(${JSON.stringify(release)}): time.sleep(0.01)`,
  ].join('\n');
  const releaseA = path.join(repos[0], 'release-a');
  const markerA = path.join(repos[0], 'started');
  const markerB = path.join(repos[1], 'started');
  const args = [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', holdScript(releaseA, markerA)];
  const children = [];
  const closed = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    for (const file of [releaseA, path.join(repos[1], 'release-b')]) {
      try { fs.writeFileSync(file, 'release'); } catch {}
    }
    await Promise.allSettled(closed);
    await removeTree(tmp);
  });
  const spawnAt = (repo, argv) => {
    const child = spawn(PYTHON, argv, { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    closed.push(once(child, 'close').then(([code]) => code));
    return child;
  };

  spawnAt(repos[0], args);
  await waitFor(() => fs.existsSync(markerA), 'first command did not start', 400);
  const second = spawnAt(repos[0], args);
  let secondOut = '';
  second.stdout.on('data', chunk => { secondOut += chunk; });
  second.stderr.on('data', chunk => { secondOut += chunk; });
  await waitFor(() => secondOut.includes('排队（'), 'second same-command did not report queueing');
  await new Promise(resolve => setTimeout(resolve, 600));

  const third = spawnAt(repos[1], [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', holdScript(path.join(repos[1], 'release-b'), markerB)]);
  let thirdOut = '';
  third.stdout.on('data', chunk => { thirdOut += chunk; });
  third.stderr.on('data', chunk => { thirdOut += chunk; });
  await waitFor(() => fs.existsSync(markerB), 'different-repo command did not start while a same-command queued', 300);
  assert.doesNotMatch(thirdOut, /排队（/);

  fs.writeFileSync(releaseA, 'release');
  fs.writeFileSync(path.join(repos[1], 'release-b'), 'release');
  const codes = await Promise.all(closed);
  assert.deepEqual(codes, [0, 0, 0], secondOut + thirdOut);
});

test('test-run：占名额的被 kill -9 名额就放，排着的接上', { timeout: 30_000 }, async (t) => {
  if (process.platform === 'win32') return t.skip('夹具依赖 POSIX kill -9 与进程探活');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { env, repos } = makeRepos(t, 3);
  const holdScript = (release, marker) => [
    'import os,time',
    `open(${JSON.stringify(marker)},'w').write(str(os.getpid())+'\\n')`,
    `while not os.path.exists(${JSON.stringify(release)}): time.sleep(0.01)`,
  ].join('\n');
  const releaseA = path.join(repos[0], 'release-a');
  const releaseB = path.join(repos[1], 'release-b');
  const releaseC = path.join(repos[2], 'release-c');
  const children = [];
  const closed = [];
  const orphanPids = [];
  const spawnAt = (repo, release, marker) => {
    const child = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', holdScript(release, marker)], {
      cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    closed.push(once(child, 'close').then(([code, signal]) => [code, signal]));
    return child;
  };
  t.after(() => {
    for (const file of [releaseA, releaseB, releaseC]) {
      try { fs.writeFileSync(file, 'release'); } catch {}
    }
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    for (const pid of orphanPids) {
      if (alive(pid)) process.kill(pid, 'SIGKILL');
    }
  });

  const holderA = spawnAt(repos[0], releaseA, path.join(repos[0], 'started'));
  spawnAt(repos[1], releaseB, path.join(repos[1], 'started'));
  await waitFor(
    () => fs.existsSync(path.join(repos[0], 'started')) && fs.existsSync(path.join(repos[1], 'started')),
    'both slot holders did not start',
    400,
  );

  const third = spawnAt(repos[2], releaseC, path.join(repos[2], 'started'));
  let thirdOut = '';
  third.stdout.on('data', chunk => { thirdOut += chunk; });
  third.stderr.on('data', chunk => { thirdOut += chunk; });
  await waitFor(() => thirdOut.includes('排队（'), 'third command did not report queueing for a slot', 400);
  assert.ok(!fs.existsSync(path.join(repos[2], 'started')));

  // kill -9 占名额的 test-run：锁挂它 fd 上，进程没了名额就放；它活着的子进程占不住
  const escaped = await readPid(path.join(repos[0], 'started'), 'slot holder child pid never became readable');
  orphanPids.push(escaped);
  holderA.kill('SIGKILL');
  await waitFor(
    () => thirdOut.includes('排到了') && fs.existsSync(path.join(repos[2], 'started')),
    'third command did not acquire the slot freed by kill -9',
    400,
  );
  assert.ok(alive(escaped), 'holder child should outlive its kill -9 wrapper');

  fs.writeFileSync(releaseB, 'release');
  fs.writeFileSync(releaseC, 'release');
  await once(third, 'close');
  const codes = (await Promise.all(closed)).map(([code]) => code);
  assert.deepEqual(codes.slice(1), [0, 0], thirdOut);
});

test('test-run：排名额中按组杀或单独 TERM 都立即退出且不启动命令', { timeout: 30_000 }, async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX 进程组和 TERM 语义');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const { env, repos } = makeRepos(t, 4);
  const holdScript = (release, marker) => [
    'import os,time',
    `open(${JSON.stringify(marker)},'w').write(str(os.getpid()))`,
    `while not os.path.exists(${JSON.stringify(release)}): time.sleep(0.01)`,
  ].join('\n');
  const releaseA = path.join(repos[0], 'release-a');
  const releaseB = path.join(repos[1], 'release-b');
  const children = [];
  const spawnAt = (repo, release, marker, detached = false) => {
    const child = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', holdScript(release, marker)], {
      cwd: repo, env, detached, stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    return child;
  };
  t.after(() => {
    for (const file of [releaseA, releaseB]) {
      try { fs.writeFileSync(file, 'release'); } catch {}
    }
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });

  const holders = [
    spawnAt(repos[0], releaseA, path.join(repos[0], 'started')),
    spawnAt(repos[1], releaseB, path.join(repos[1], 'started')),
  ].map(child => once(child, 'close').then(([code]) => code));
  await waitFor(
    () => fs.existsSync(path.join(repos[0], 'started')) && fs.existsSync(path.join(repos[1], 'started')),
    'both slot holders did not start',
    400,
  );

  const grouped = spawnAt(repos[2], path.join(repos[2], 'release-c'), path.join(repos[2], 'started'), true);
  const termed = spawnAt(repos[3], path.join(repos[3], 'release-d'), path.join(repos[3], 'started'));
  let groupedOut = '';
  let termedOut = '';
  grouped.stdout.on('data', chunk => { groupedOut += chunk; });
  grouped.stderr.on('data', chunk => { groupedOut += chunk; });
  termed.stdout.on('data', chunk => { termedOut += chunk; });
  termed.stderr.on('data', chunk => { termedOut += chunk; });
  await waitFor(
    () => groupedOut.includes('排队（') && termedOut.includes('排队（'),
    'slot-queued wrappers did not report before exit',
    400,
  );
  assert.ok(!fs.existsSync(path.join(repos[2], 'started')));
  assert.ok(!fs.existsSync(path.join(repos[3], 'started')));

  const groupedClosed = once(grouped, 'close');
  process.kill(-grouped.pid, 'SIGKILL');
  const [, groupedSignal] = await groupedClosed;
  assert.equal(groupedSignal, 'SIGKILL');
  termed.kill('SIGTERM');
  const [, termedSignal] = await once(termed, 'close');
  assert.equal(termedSignal, 'SIGTERM');
  assert.ok(!fs.existsSync(path.join(repos[2], 'started')));
  assert.ok(!fs.existsSync(path.join(repos[3], 'started')));

  fs.writeFileSync(releaseA, 'release');
  fs.writeFileSync(releaseB, 'release');
  assert.deepEqual(await Promise.all(holders), [0, 0]);
});

test('test-run：排不到不硬跑，一直等、每满一段报一次', { timeout: 30_000 }, async (t) => {
  if (process.platform === 'win32') return t.skip('夹具使用 POSIX flock 和进程信号');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const f = makeRepo(t);
  const holdScript = [
    'import os,time',
    'open("started","w").write(str(os.getpid()))',
    'while not os.path.exists("release"): time.sleep(0.01)',
  ].join('\n');
  const args = [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', holdScript];
  const holder = spawn(PYTHON, args, { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  const holderClosed = once(holder, 'close');
  await waitFor(() => fs.existsSync(path.join(f.repo, 'started')), 'queue holder did not start', 400);

  const probe = [
    'import importlib.util,sys',
    `spec=importlib.util.spec_from_file_location("test_run_tool",${JSON.stringify(TEST_RUN)})`,
    'mod=importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'mod.LOCK_TRY_SECONDS=0.05',
    'mod.LOCK_REPORT_SECONDS=0.3',
    `sys.argv=["test-run","--",${JSON.stringify(PYTHON)},"-c",${JSON.stringify(holdScript)}]`,
    'raise SystemExit(mod.main())',
  ].join(';');
  const waiter = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', probe], { cwd: f.worktree, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let waiterOut = '';
  waiter.stdout.on('data', chunk => { waiterOut += chunk; });
  waiter.stderr.on('data', chunk => { waiterOut += chunk; });
  const waiterClosed = once(waiter, 'close');
  t.after(() => {
    for (const file of [path.join(f.repo, 'release'), path.join(f.worktree, 'release')]) {
      try { fs.writeFileSync(file, 'release'); } catch {}
    }
    if (waiter.exitCode === null && waiter.signalCode === null) waiter.kill('SIGKILL');
    if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
  });

  await waitFor(() => (waiterOut.match(/还在排/g) || []).length >= 2, 'waiter did not keep reporting while queued', 400);
  assert.ok(!fs.existsSync(path.join(f.worktree, 'started')), 'queued command started before the holder released');
  assert.doesNotMatch(waiterOut, /等满.*没排到|直接跑/);

  fs.writeFileSync(path.join(f.repo, 'release'), 'release');
  const [holderCode] = await holderClosed;
  assert.equal(holderCode, 0);
  await waitFor(
    () => waiterOut.includes('排到了') && fs.existsSync(path.join(f.worktree, 'started')),
    'waiter did not acquire the released lock',
    400,
  );
  fs.writeFileSync(path.join(f.worktree, 'release'), 'release');
  const [waiterCode] = await waiterClosed;
  assert.equal(waiterCode, 0, waiterOut);
});

function sceneMaker(tmp) {
  return (name, { dirHours, logHours = dirHours, withLog = true }) => {
    const root = path.join(tmp, name);
    fs.mkdirSync(root);
    for (const sub of ['home', 'tmp']) {
      fs.mkdirSync(path.join(root, sub));
      fs.writeFileSync(path.join(root, sub, 'kept.txt'), 'x');
    }
    if (withLog) fs.writeFileSync(path.join(root, 'run.log'), 'log');
    const hoursAgo = hours => new Date(Date.now() - hours * 3600 * 1000);
    fs.utimesSync(root, hoursAgo(dirHours), hoursAgo(dirHours));
    // 判满一天看的是 run.log：两份时刻一起摆，哪一份老都不含糊
    if (withLog) fs.utimesSync(path.join(root, 'run.log'), hoursAgo(logHours), hoursAgo(logHours));
    return root;
  };
}

test('test-run：扫旧现场满一天只留 run.log、满七天删，锁目录和不认的不碰', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const scene = sceneMaker(tmp);
  const twoDays = scene('mousecrew-test-run-two-days', { dirHours: 48 });
  const eightDays = scene('mousecrew-test-run-eight-days', { dirHours: 8 * 24 });
  const halfDay = scene('mousecrew-test-run-half-day', { dirHours: 12 });
  const freshLog = scene('mousecrew-test-run-fresh-log', { dirHours: 10 * 24, logHours: 0 });
  const noLog = scene('mousecrew-test-run-no-log', { dirHours: 10 * 24, withLog: false });
  const locks = path.join(tmp, 'mousecrew-test-run-locks');
  const slots = path.join(tmp, 'mousecrew-test-run-slots');
  for (const [dir, marker] of [[locks, 'queue.lock'], [slots, 'slot-1.lock']]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, marker), 'held');
    fs.utimesSync(dir, new Date(Date.now() - 10 * 24 * 3600 * 1000), new Date(Date.now() - 10 * 24 * 3600 * 1000));
  }

  const out = run(TEST_RUN, ['--', PYTHON, '-X', 'utf8', '-c', 'print("一下跑完")'], tmp, envFor(tmp));
  assert.equal(out.status, 0, out.stdout + out.stderr);

  assert.ok(fs.existsSync(path.join(twoDays, 'run.log')));
  assert.ok(!fs.existsSync(path.join(twoDays, 'home')) && !fs.existsSync(path.join(twoDays, 'tmp')));
  assert.ok(!fs.existsSync(eightDays));
  for (const kept of [halfDay, freshLog]) {
    assert.ok(fs.existsSync(path.join(kept, 'run.log')), kept);
    assert.ok(fs.existsSync(path.join(kept, 'home', 'kept.txt')), kept);
    assert.ok(fs.existsSync(path.join(kept, 'tmp', 'kept.txt')), kept);
  }
  assert.ok(fs.existsSync(path.join(noLog, 'home', 'kept.txt')) && fs.existsSync(path.join(noLog, 'tmp', 'kept.txt')));
  for (const [dir, marker] of [[locks, 'queue.lock'], [slots, 'slot-1.lock']]) {
    assert.ok(fs.existsSync(path.join(dir, marker)), dir);
  }
});

test('test-run：旧现场删不动就跳过，退出码和汇总行照旧，扫的不进输出', (t) => {
  if (process.platform === 'win32') return t.skip('夹具使用 POSIX 文件权限');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const scene = sceneMaker(tmp);
  const stuck = scene('mousecrew-test-run-stuck', { dirHours: 48 });
  const blocker = path.join(stuck, 'home', 'blocked');
  fs.mkdirSync(blocker);
  perms.restrict(blocker, 0o000);
  let out;
  try {
    out = run(TEST_RUN, ['--', 'sh', '-c', 'printf "ℹ tests 3\\n"; exit 1'], tmp, envFor(tmp));
  } finally {
    perms.allow(blocker, 0o755);
  }
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.match(out.stdout, /ℹ tests 3/);
  assert.doesNotMatch(out.stdout, /扫|旧现场|run\.log 满/);
});

test('test-run：TEST_RUN_LOG_ONLY=1 红命令也只留 run.log，命令环境里看不到它', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const probe = 'import os; print("logonly=" + os.environ.get("TEST_RUN_LOG_ONLY", "无")); raise SystemExit(1)';
  const args = ['--', PYTHON, '-X', 'utf8', '-c', probe];
  const logOnly = run(TEST_RUN, args, tmp, envFor(tmp, { TEST_RUN_LOG_ONLY: '1' }));
  assert.equal(logOnly.status, 1, logOnly.stdout + logOnly.stderr);
  assert.match(logOnly.stdout, /logonly=无/);
  const stripped = path.dirname(logOnly.stdout.match(/▶ 日志：(.+)/)[1].trim());
  assert.ok(fs.existsSync(path.join(stripped, 'run.log')));
  assert.ok(!fs.existsSync(path.join(stripped, 'home')) && !fs.existsSync(path.join(stripped, 'tmp')));

  const plain = run(TEST_RUN, args, tmp, envFor(tmp));
  assert.equal(plain.status, 1, plain.stdout + plain.stderr);
  const kept = path.dirname(plain.stdout.match(/▶ 日志：(.+)/)[1].trim());
  assert.ok(fs.existsSync(path.join(kept, 'home')) && fs.existsSync(path.join(kept, 'tmp')));
});

test('timeout 和 test-run：Windows 上 help 和错误参数退出码', { skip: process.platform !== 'win32' || PYTHON_SKIP || SHELL_SKIP }, (t) => {
  const tmp = tmpdir(t);
  for (const [tool, bad] of [['timeout', ['invalid', 'x']], ['test-run', ['--secs', 'bad', '--', process.execPath]]]) {
    const help = spawnSyncInShell(TOOL, [tool, '--help'], { cwd: tmp, env: envFor(tmp), encoding: 'utf8', timeout: 60000 });
    assert.equal(help.status, 0, help.stderr);
    const failure = spawnSyncInShell(TOOL, [tool, ...bad], { cwd: tmp, env: envFor(tmp), encoding: 'utf8', timeout: 60000 });
    assert.equal(failure.status, 2, failure.stdout + failure.stderr);
  }
});

test('timeout：Windows 经 Git Bash 正常透传退出码和参数', { skip: process.platform !== 'win32' || PYTHON_SKIP || SHELL_SKIP }, (t) => {
  const tmp = tmpdir(t);
  const out = spawnSyncInShell(TOOL, ['timeout', '10', process.execPath, '-e', 'console.log(process.argv[1]); process.exit(7)', 'two words'], {
    cwd: tmp, encoding: 'utf8', env: envFor(tmp), timeout: 60000,
  });
  assert.equal(out.status, 7, out.stderr);
  assert.match(out.stdout, /two words/);
});

test('test-run：Windows 经 Git Bash 正常透传退出码和参数', { skip: process.platform !== 'win32' || PYTHON_SKIP || SHELL_SKIP }, (t) => {
  const tmp = tmpdir(t);
  const out = spawnSyncInShell(TOOL, ['test-run', '--', process.execPath, '-e', 'console.log(process.argv[1]); process.exit(7)', 'two words'], {
    cwd: tmp, encoding: 'utf8', env: envFor(tmp), timeout: 60000,
  });
  assert.equal(out.status, 7, out.stdout + out.stderr);
  assert.match(out.stdout, /two words/);
});
