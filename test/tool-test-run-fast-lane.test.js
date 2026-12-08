const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');

const ROOT = path.resolve(__dirname, '..');
const TEST_RUN = path.join(ROOT, 'kit', 'tools', 'test-run.py');
const { toolPython: PYTHON, spawnPath: PYTHON_PATH, flags: PYTHON_FLAGS, toolSkip: PYTHON_SKIP } = require('./system-python');
const BASE_ENV = { PATH: PYTHON_PATH, LANG: 'en_US.UTF-8' };

function tmpdir(t, prefix = 'tool-test-run-fast-', cleanup = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (cleanup) t.after(() => removeTree(dir));
  return dir;
}

async function removeTree(dir) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt >= 40) throw error;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
}

async function waitFor(check, message, turns = 500) {
  for (let i = 0; i < turns; i += 1) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(message);
}

function makeScene(t, count, extraEnv = {}) {
  const tmp = tmpdir(t, 'tool-test-run-fast-', false);
  const env = {
    ...BASE_ENV,
    HOME: path.join(tmp, 'outer-home'),
    TMPDIR: path.join(tmp, 'locks'),
    MOUSECREW_TEST_RUN_SLOT_DIR: path.join(tmp, 'slots'),
    ...extraEnv,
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
    repos.push(repo);
  }
  const scene = { tmp, env, repos, abort: path.join(tmp, 'abort'), releases: [], processes: [] };
  t.after(async () => {
    fs.writeFileSync(scene.abort, 'abort');
    for (const { child } of scene.processes) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    for (const release of scene.releases) {
      try { release(); } catch {}
    }
    await Promise.allSettled(scene.processes.map(run => run.closed));
    await removeTree(tmp);
  });
  return scene;
}

// 在 repo 里写一份「写 marker、等 release 文件（或 abort）再退」的 node --test 测试文件
function blockingTestFile(repo, name = 'blocking.test.js') {
  const file = path.join(repo, name);
  fs.writeFileSync(file, [
    "const fs=require('fs'),os=require('os'),path=require('path');",
    "const m=process.env.MARKER,r=process.env.RELEASE,a=process.env.ABORTF;",
    "fs.writeFileSync(m,''+process.pid);",
    "const t0=Date.now();",
    // 兜底：包它的 test-run 被 SIGKILL 收不动树时，靠 release/abort 文件退；repo 被扫掉或活满 300 秒也退
    "(function w(){if(fs.existsSync(r)||fs.existsSync(a)||!fs.existsSync(__filename)||Date.now()-t0>300000)process.exit(0);setTimeout(w,10)})();",
  ].join('\n'));
  return file;
}

const started = run => fs.existsSync(run.marker);
const releaseRun = run => fs.writeFileSync(run.release, 'release');

// 起一份 test-run 包 python3 -c <阻塞脚本>：大份（没历史、不是 node --test），占一个普通名额
function holdRun(t, scene, index) {
  const repo = scene.repos[index];
  const marker = path.join(repo, 'started');
  const release = path.join(repo, 'release');
  const script = [
    'import os,time',
    `open(${JSON.stringify(marker)},'w').write(str(os.getpid()))`,
    'start=time.time()',
    `while not os.path.exists(${JSON.stringify(release)}) and not os.path.exists(${JSON.stringify(scene.abort)}) and os.path.isdir(${JSON.stringify(repo)}) and time.time()-start<300: time.sleep(0.01)`,
  ].join('\n');
  const child = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', script], {
    cwd: repo,
    env: { ...scene.env, TMPDIR: fs.mkdtempSync(path.join(scene.tmp, `tmp-${index}-`)) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const run = { child, output: '', marker, release };
  child.stdout.on('data', chunk => { run.output += chunk; });
  child.stderr.on('data', chunk => { run.output += chunk; });
  run.closed = once(child, 'close');
  scene.releases.push(() => releaseRun(run));
  scene.processes.push(run);
  return run;
}

// 起一份 test-run 包 node --test <repo 里写好的阻塞测试文件>：没历史时按「明写 1 份」认小份
// 同一个 repo 跑两回的用 tag 给 marker/release 换个名，不拿上一份写下的当「起来了」
function nodeTestRun(t, scene, index, { files = 1, args = [], env = {}, tag = '', list, nodeArgs = [] } = {}) {
  const repo = scene.repos[index];
  const marker = path.join(repo, `started${tag}`);
  const release = path.join(repo, `release${tag}`);
  if (!list) {
    list = [];
    for (let i = 0; i < files; i += 1) {
      list.push(blockingTestFile(repo, files === 1 ? 'blocking.test.js' : `blocking-${i}.test.js`));
    }
  }
  const child = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN,
    '--env', `MARKER=${marker}`, '--env', `RELEASE=${release}`, '--env', `ABORTF=${scene.abort}`,
    ...args, '--', process.execPath, '--test', '--test-timeout=90000', ...nodeArgs, ...list], {
    cwd: repo,
    env: { ...scene.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const run = { child, output: '', marker, release };
  child.stdout.on('data', chunk => { run.output += chunk; });
  child.stderr.on('data', chunk => { run.output += chunk; });
  run.closed = once(child, 'close');
  scene.releases.push(() => releaseRun(run));
  scene.processes.push(run);
  return run;
}

// 起一份 test-run 包任意 python3 -c <脚本>（marker/release 由参数给）：配历史用
function scriptRun(t, scene, index, script, { args = [], env = {}, marker = 'started', release = 'release' } = {}) {
  const repo = scene.repos[index];
  const child = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, ...args, '--', PYTHON, '-c', script], {
    cwd: repo,
    env: { ...scene.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const run = { child, output: '', marker: path.join(repo, marker), release: path.join(repo, release) };
  child.stdout.on('data', chunk => { run.output += chunk; });
  child.stderr.on('data', chunk => { run.output += chunk; });
  run.closed = once(child, 'close');
  scene.releases.push(() => releaseRun(run));
  scene.processes.push(run);
  return run;
}

const FAST_FREE_PROBE = `import fcntl,sys
try:
 f=open(${JSON.stringify('@@SLOT@@')},'a+')
 fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB);print('FREE')
except BlockingIOError: print('HELD')
except OSError: print('ERR')`;

function fastSlotHeld(scene) {
  const probe = FAST_FREE_PROBE.replace('@@SLOT@@', path.join(scene.env.MOUSECREW_TEST_RUN_SLOT_DIR, 'fast-slot.lock'));
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', probe], { encoding: 'utf8', env: BASE_ENV });
  return (out.stdout || '').trim() === 'HELD';
}

test('普通名额满时 node --test 1 份走快车道几秒起跑、日志写快车道', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  if (process.platform === 'win32') return t.skip('flock 探测是 POSIX 的');
  const scene = makeScene(t, 3);
  const holders = [holdRun(t, scene, 0), holdRun(t, scene, 1)];
  await waitFor(() => started(holders[0]) && started(holders[1]), '两个占名额的没起来');

  const small = nodeTestRun(t, scene, 2);
  await waitFor(() => started(small), '小份没有绕过普通名额从快车道起来');
  await waitFor(() => small.output.includes('快车道'), '日志里没写快车道');
  releaseRun(small);
  const [code] = await small.closed;
  assert.equal(code, 0, small.output);
});

test('两份小份先后到：先挂号的走快车道，后一份等它跑完接上', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  if (process.platform === 'win32') return t.skip('flock 探测是 POSIX 的');
  const scene = makeScene(t, 4);
  const holders = [holdRun(t, scene, 0), holdRun(t, scene, 1)];
  await waitFor(() => started(holders[0]) && started(holders[1]), '两个占名额的没起来');

  const first = nodeTestRun(t, scene, 2);
  await waitFor(() => started(first), '第一份小份没走快车道起来');
  const second = nodeTestRun(t, scene, 3);
  await waitFor(() => second.output.includes('排队'), '第二份小份没报排队', 200);
  assert.ok(!started(second), '第二份不该在第一份没跑完时起来');
  releaseRun(first);
  await waitFor(() => started(second), '第一份跑完第二份没接上');
  releaseRun(second);
  const [[c1], [c2]] = await Promise.all([first.closed, second.closed]);
  assert.equal(c1, 0, first.output);
  assert.equal(c2, 0, second.output);
});

test('大份（node --test 13 份）快车道空着也不拿、排在普通队', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  if (process.platform === 'win32') return t.skip('flock 探测是 POSIX 的');
  const scene = makeScene(t, 3);
  const holders = [holdRun(t, scene, 0), holdRun(t, scene, 1)];
  await waitFor(() => started(holders[0]) && started(holders[1]), '两个占名额的没起来');

  const big = nodeTestRun(t, scene, 2, { files: 13 });
  await waitFor(() => big.output.includes('排队'), '大份没报排队', 200);
  // 通配写法（npm test 的 test/*.test.js）不是「明写」，一样是大份
  const globbed = nodeTestRun(t, scene, 2, { list: ['test/*.test.js'], tag: '-glob' });
  await waitFor(() => globbed.output.includes('排队'), '通配那份没报排队', 200);
  // 布尔参数（--trace-warnings / --experimental-test-coverage 不带值）不该吞掉后面那份文件：13 份还是大份
  const boolFlag = nodeTestRun(t, scene, 2, { files: 13, nodeArgs: ['--trace-warnings'], tag: '-flag' });
  const coverFlag = nodeTestRun(t, scene, 2, { files: 13, nodeArgs: ['--experimental-test-coverage'], tag: '-cover' });
  await waitFor(() => boolFlag.output.includes('排队'), '带布尔 flag 的大份没报排队', 200);
  await waitFor(() => coverFlag.output.includes('排队'), '带 coverage flag 的大份没报排队', 200);
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.ok(!started(big), '大份不该绕过普通名额');
  assert.ok(!started(globbed), '通配那份不该绕过普通名额');
  assert.ok(!started(boolFlag), '带布尔 flag 的 13 份不该绕过普通名额');
  assert.ok(!started(coverFlag), '带 coverage flag 的 13 份不该绕过普通名额');
  assert.ok(!fastSlotHeld(scene), '大份不该拿快车道');
  globbed.child.kill('SIGKILL');
  boolFlag.child.kill('SIGKILL');
  coverFlag.child.kill('SIGKILL');
  await Promise.all([globbed.closed, boolFlag.closed, coverFlag.closed]);
  releaseRun(holders[0]);
  await waitFor(() => started(big), '名额空了以后大份没起来');
  releaseRun(big);
  const [code] = await big.closed;
  assert.equal(code, 0, big.output);
});

test('历史：上回 ≤60 秒的非 node --test 命令走快车道，日志记「上回 N 秒」', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  if (process.platform === 'win32') return t.skip('flock 探测是 POSIX 的');
  const scene = makeScene(t, 4);
  const holders = [holdRun(t, scene, 0), holdRun(t, scene, 1)];
  await waitFor(() => started(holders[0]) && started(holders[1]), '两个占名额的没起来');

  // 同一仓同一命令先跑一次留下历史（--env 不进钥匙，MARK 换个值命令还是同一条）
  const markScript = 'import os\nopen(os.environ["MARK"],\'w\').write(\'ok\')';
  releaseRun(holders[0]);
  const quick = scriptRun(t, scene, 2, markScript, {
    args: ['--env', `MARK=${path.join(scene.repos[2], 'quick-done')}`],
  });
  await waitFor(() => fs.existsSync(path.join(scene.repos[2], 'quick-done')), '第一回没跑完');
  await quick.closed;

  // 空出来的普通名额补回去，逼第二回只能走快车道
  const refill = holdRun(t, scene, 3);
  await waitFor(() => started(refill), '补位的占名额的没起来');
  const again = scriptRun(t, scene, 2, markScript, {
    args: ['--env', `MARK=${path.join(scene.repos[2], 'again-started')}`],
  });
  await waitFor(() => fs.existsSync(path.join(scene.repos[2], 'again-started')), '同一命令第二回没走快车道起来');
  await waitFor(() => again.output.includes('快车道：上回'), '日志没写「快车道：上回 N 秒」');
  const [code] = await again.closed;
  assert.equal(code, 0, again.output);
});

test('历史：上回 >60 秒的 node --test 1 份走普通道', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  if (process.platform === 'win32') return t.skip('flock 探测是 POSIX 的');
  // 调小「小份」阈值，跑一次 ~0.3 秒的 node --test：上回 > 阈值 ⇒ 第二回认成大份
  const scene = makeScene(t, 3, { MOUSECREW_TEST_RUN_SMALL_SECONDS: '0.05' });
  const repo = scene.repos[2];
  blockingTestFile(repo);
  const first = nodeTestRun(t, scene, 2);
  await waitFor(() => started(first), '第一回没起来');
  releaseRun(first);
  await first.closed;

  const holders = [holdRun(t, scene, 0), holdRun(t, scene, 1)];
  await waitFor(() => started(holders[0]) && started(holders[1]), '两个占名额的没起来');
  const second = nodeTestRun(t, scene, 2, { tag: '-second' });
  await waitFor(() => second.output.includes('排队'), '大份没报排队', 200);
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.ok(!started(second), '上回超时长的那份不该走快车道');
  assert.ok(!fastSlotHeld(scene), '大份不该拿快车道');
});

test('快车道到点：退 124、打提示行、下回认成大份', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const scene = makeScene(t, 1, { MOUSECREW_TEST_RUN_FAST_SECONDS: '2', MOUSECREW_TEST_RUN_SMALL_SECONDS: '1' });
  const stuck = nodeTestRun(t, scene, 0);
  const [code] = await stuck.closed;
  assert.equal(code, 124, stuck.output);
  assert.match(stuck.output, /快车道到 \S+ 分钟没跑完，已停；这条命令下回自动走普通道，要现在重跑加 --lane normal/, stuck.output);

  // 下回同一命令：历史记的是到点的时间，超过小份阈值 ⇒ 普通道（普通名额空着照样起得来）
  const again = nodeTestRun(t, scene, 0, { tag: '-again' });
  await waitFor(() => started(again) || again.output.includes('普通道'), '第二回没动静', 200);
  assert.match(again.output, /普通道：/, again.output);
  releaseRun(again);
  const [code2] = await again.closed;
  assert.equal(code2, 0, again.output);
});

test('布尔参数不吞文件：node --test --trace-warnings 12 份走快车道（正对照）', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  if (process.platform === 'win32') return t.skip('flock 探测是 POSIX 的');
  const scene = makeScene(t, 3);
  const holders = [holdRun(t, scene, 0), holdRun(t, scene, 1)];
  await waitFor(() => started(holders[0]) && started(holders[1]), '两个占名额的没起来');
  const small = nodeTestRun(t, scene, 2, { files: 12, nodeArgs: ['--trace-warnings'] });
  await waitFor(() => started(small), '带布尔 flag 的 12 份没走快车道起来');
  await waitFor(() => small.output.includes('快车道'), '日志里没写快车道');
  releaseRun(small);
  const [code] = await small.closed;
  assert.equal(code, 0, small.output);
});

test('等同命令锁那份放锁后照新历史重判：第一回快道到点，第二回走普通道', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const scene = makeScene(t, 1, { MOUSECREW_TEST_RUN_FAST_SECONDS: '2', MOUSECREW_TEST_RUN_SMALL_SECONDS: '1' });
  const first = nodeTestRun(t, scene, 0);
  await waitFor(() => started(first), '第一份没起来');
  const second = nodeTestRun(t, scene, 0, { tag: '-2' });
  await waitFor(() => second.output.includes('排队（同项目同命令同时只跑一份'), '第二份没在等同命令锁', 200);
  const [code] = await first.closed;
  assert.equal(code, 124, first.output);
  // 第一份到点写下 >1 秒的历史，第二份拿到同命令锁时该照新历史判成大份
  await waitFor(() => second.output.includes('普通道'), '第二份没照新历史走普通道');
  await waitFor(() => started(second), '第二份没起');
  assert.ok(!fastSlotHeld(scene), '第二份不该拿快车道');
  releaseRun(second);
  const [code2] = await second.closed;
  assert.equal(code2, 0, second.output);
});

test('--lane normal：小份也走普通道', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const scene = makeScene(t, 1);
  const run = nodeTestRun(t, scene, 0, { args: ['--lane', 'normal'] });
  await waitFor(() => started(run) || run.output.includes('普通道'), '没跑也没报普通道', 200);
  assert.match(run.output, /普通道：--lane normal/, run.output);
  releaseRun(run);
  const [code] = await run.closed;
  assert.equal(code, 0, run.output);
});

test('快车道上同项目同命令照旧只跑一份', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const scene = makeScene(t, 2);
  const first = nodeTestRun(t, scene, 0);
  await waitFor(() => started(first), '第一份没起来');
  const second = nodeTestRun(t, scene, 0, { tag: '-2' });
  await waitFor(() => second.output.includes('排队（同项目同命令同时只跑一份'), '第二份没在等同命令锁', 200);
  assert.ok(!started(second));
  releaseRun(first);
  await waitFor(() => started(second), '第一份放锁后第二份没接上');
  releaseRun(second);
  const [[c1], [c2]] = await Promise.all([first.closed, second.closed]);
  assert.equal(c1, 0, first.output);
  assert.equal(c2, 0, second.output);
});

test('让着的小份不占快车队位：别的小份绕过它拿快车道', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  if (process.platform === 'win32') return t.skip('flock 探测是 POSIX 的');
  // F0 占住快车道，X1（小份）落到普通名额；放掉 F0 以后 X2（同命令小份）挂上快车队号、
  // 在等同命令——让着的号不占快车队位，后来的小份 Y 绕过它直拿快车道。X1 跑完 X2 照号接上。
  const scene = makeScene(t, 4);
  const f0 = nodeTestRun(t, scene, 0);
  await waitFor(() => started(f0), '占快车道的没起来');
  const x1 = nodeTestRun(t, scene, 1);
  await waitFor(() => started(x1), '普通名额那份没起来');
  releaseRun(f0);
  await f0.closed;

  const x2 = nodeTestRun(t, scene, 1, { tag: '-2' });
  await waitFor(() => x2.output.includes('同项目同命令'), '同命令的小份没在让：' + x2.output, 200);
  const y = nodeTestRun(t, scene, 3);
  await waitFor(() => started(y), '让着的小份挡住了后面的小份：' + y.output);
  releaseRun(y);
  releaseRun(x1);
  await waitFor(() => started(x2), 'X1 跑完同命令那份没接上：' + x2.output);
  releaseRun(x2);
  const [[c1], [c2], [c3]] = await Promise.all([x1.closed, x2.closed, y.closed]);
  assert.equal(c1, 0, x1.output);
  assert.equal(c2, 0, x2.output);
  assert.equal(c3, 0, y.output);
});

test('快车名额被占、普通名额空：小份拿普通名额按普通道跑，不吃快道限时', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  if (process.platform === 'win32') return t.skip('flock 占位是 POSIX 的');
  // poll_entry 回的车道是「有没有资格排快车道」而不是拿到哪把锁——
  // 快车道被人占着、小份拿到普通名额也报 'fast'，main 照它把 --secs 缩到快道限时，
  // 跑不完的命令被当到点收掉。这里复现：fast-slot 被占，小份应拿普通名额、按 --secs 跑完。
  const scene = makeScene(t, 1, { MOUSECREW_TEST_RUN_FAST_SECONDS: '0.4' });
  const holdFast = `import fcntl,time\n` +
    `f=open(${JSON.stringify('<SLOTDIR>')},'a+')\n` +
    `fcntl.flock(f,fcntl.LOCK_EX)\n` +
    `open(${JSON.stringify('<HELD>')},'w').write('held')\n` +
    'time.sleep(60)'; const slotDir = path.join(scene.env.MOUSECREW_TEST_RUN_SLOT_DIR, 'fast-slot.lock');
  const heldMark = path.join(scene.tmp, 'fast-held');
  const holder = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c',
    holdFast.replace('<SLOTDIR>', slotDir).replace('<HELD>', heldMark)], { env: scene.env });
  scene.processes.push({ child: holder, closed: once(holder, 'close'), output: '' });
  await waitFor(() => fs.existsSync(heldMark), '占快车道的没起来');

  // 历史按「同一命令、同一仓库」记：预热和实跑必须是同一个命令，第二回才判成小份。
  // 先起没历史的第一份（普通道跑 1.2s 写完历史），再拿同一命令起第二份——快车道被占，
  // 它只能拿普通名额；套错限时那份连 node 都没起完就被收了。
  const doneMark = path.join(scene.repos[0], 'slept-done');
  const smallScript = `import time\ntime.sleep(1.2)\nopen(${JSON.stringify(doneMark)},'w').write('ok')`;
  const warmup = scriptRun(t, scene, 0, smallScript, { marker: 'started-1', release: 'release-1' });
  const [warmupCode] = await warmup.closed;
  assert.equal(warmupCode, 0, warmup.output);
  fs.unlinkSync(doneMark);
  const run = scriptRun(t, scene, 0, smallScript,
    { marker: 'started-2', release: 'release-2' });
  const [code] = await run.closed;
  assert.equal(code, 0, '普通名额上的小份被套了快道限时：' + run.output);
  assert.ok(fs.existsSync(doneMark), '命令没跑完：' + run.output);
  assert.ok(run.output.includes('普通道'), '日志没写普通道：' + run.output);
  holder.kill('SIGKILL');
});

test('读不了的活号：普通队、快车队各一份都记前号、不崩在 None 上', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  if (process.platform === 'win32') return t.skip('flock 占位是 POSIX 的');
  // _live_entries 把 open 不了的 .wait 记成活号（句柄 None），
  // 扫描收尾却无条件 close——两条队的清理都要认 None。这里用「path 命中就 PermissionError」
  // 的注入重走真入口，断言不崩、拿到名额正常起跑。on Windows 的 deny-share 是同一类。
  const scene = makeScene(t, 1, { MOUSECREW_TEST_RUN_FAST_SECONDS: '0.4' });
  const slotDir = scene.env.MOUSECREW_TEST_RUN_SLOT_DIR;
  fs.writeFileSync(path.join(slotDir, 'queue-counter'), '1\n');
  fs.writeFileSync(path.join(slotDir, 'fast-queue-counter'), '1\n');
  const waitPaths = [path.join(slotDir, 'queue-000000000001.wait'),
    path.join(slotDir, 'fast-queue-000000000001.wait')];
  const heldMark = path.join(scene.tmp, 'tickets-held');
  // 把锁着的句柄留在列表里：⛔ 复用 f——关掉前一个号等于帮它撤号、被清成死号
  const holderScript = [`import fcntl,time`,
    `kept=[]`,
    `for p in ${JSON.stringify(waitPaths)}:`,
    ` f=open(p,'x+');fcntl.flock(f,fcntl.LOCK_EX);kept.append(f)`,
    `open(${JSON.stringify(heldMark)},'w').write('held')`,
    `time.sleep(60)`].join('\n');
  const holder = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', holderScript], { env: scene.env });
  scene.processes.push({ child: holder, closed: once(holder, 'close'), output: '' });
  await waitFor(() => fs.existsSync(heldMark), '占号的没起来');

  // 预热和实跑用同一个命令（同仓库）：历史共享，注入的那份才判成小份、挂上快车队号，
  // 扫描才能扫到普通队、快车队各一份读不了的活号
  const ranMark = path.join(scene.repos[0], 'ran');
  const cmd = [PYTHON, '-c', `open(${JSON.stringify(ranMark)},'w').write('ok')`];
  const warmup = scriptRun(t, scene, 0, `open(${JSON.stringify(ranMark)},'w').write('ok')`,
    { marker: 'started-1', release: 'release-1' });
  const [warmupCode] = await warmup.closed;
  assert.equal(warmupCode, 0, warmup.output);
  fs.unlinkSync(ranMark);
  const launcher = [
    'import builtins,importlib.util,os,sys',
    `spec=importlib.util.spec_from_file_location('cand',${JSON.stringify(TEST_RUN)})`,
    'mod=importlib.util.module_from_spec(spec);spec.loader.exec_module(mod)',
    'orig=builtins.open',
    `banned=${JSON.stringify(waitPaths)}`,
    'def guard(path,*a,**k):',
    '    if os.fspath(path) in banned: raise PermissionError(\'injected ticket open failure\')',
    '    return orig(path,*a,**k)',
    'builtins.open=guard',
    `sys.argv=${JSON.stringify(['test-run', '--secs', '30', '--', ...cmd])}`,
    'raise SystemExit(mod.main())',
  ].join('\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', launcher],
    { cwd: scene.repos[0], env: scene.env, encoding: 'utf8', timeout: 60_000 });
  assert.ok(!/AttributeError/.test(out.stderr || ''), '崩在 None.close 上：' + out.stderr);
  assert.equal(out.status, 0, '读不了的活号该记前号、拿到名额起跑：' + (out.stdout || '') + (out.stderr || ''));
  assert.ok(fs.existsSync(ranMark), '命令没起：' + (out.stdout || ''));
  holder.kill('SIGKILL');
});

test('mutate 认得出快车道上占着这棵树的那份', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const scene = makeScene(t, 1);
  const run = nodeTestRun(t, scene, 0);
  await waitFor(() => started(run), '快车道那份没起来');
  const script = [
    'import importlib.util,os,sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})`,
    `spec=importlib.util.spec_from_file_location('mutate', ${JSON.stringify(path.join(ROOT, 'kit', 'tools', 'mutate.py'))})`,
    'm=importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(m)',
    `print(m.test_run_in_tree(${JSON.stringify(fs.realpathSync(scene.repos[0]))}, ${JSON.stringify(scene.env.MOUSECREW_TEST_RUN_SLOT_DIR)}))`,
  ].join('\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', script], { encoding: 'utf8', env: scene.env });
  assert.equal(out.status, 0, out.stderr + out.stdout);
  if (process.platform === 'win32') {
    // Windows 上名额锁把第 0 个字节锁着，别的进程读不出占位行：认得出「有份在跑」就够
    assert.equal(out.stdout.trim(), '另一份还在跑', 'test_run_in_tree 没认出快车道上占着的那份：' + out.stdout);
  } else {
    assert.ok(out.stdout.includes(scene.repos[0]), 'test_run_in_tree 没认出快车道上的那份：' + out.stdout);
  }
  releaseRun(run);
  await run.closed;
});

test('快车道上那份 kill -9 以后后面的小份接上', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  if (process.platform === 'win32') return t.skip('kill -9 是 POSIX 的');
  const scene = makeScene(t, 2);
  const first = nodeTestRun(t, scene, 0);
  await waitFor(() => started(first), '第一份小份没走快车道起来');
  const second = nodeTestRun(t, scene, 1);
  await waitFor(() => second.output.includes('排队'), '第二份没报排队', 200);
  first.child.kill('SIGKILL');
  await waitFor(() => started(second), 'kill -9 以后第二份小份没接上快车道');
  releaseRun(second);
  const [code] = await second.closed;
  assert.equal(code, 0, second.output);
});
