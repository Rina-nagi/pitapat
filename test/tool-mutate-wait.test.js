const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { shellQuote } = require('./shell-quote');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');

const WAIT_RELEASE = (releasePath) => (
  `import os,time,sys\nfor _ in range(6000):\n    if os.path.exists(${JSON.stringify(releasePath)}): sys.exit(0)\n    time.sleep(0.01)\nsys.exit(3)`
);

const EXIT_ONE_AFTER_RELEASE = (releasePath) => (
  `import os,time,sys\nfor _ in range(6000):\n    if os.path.exists(${JSON.stringify(releasePath)}): sys.exit(1)\n    time.sleep(0.01)\nsys.exit(3)`
);

const CLOSE_OUTPUT_THEN_EXIT_ONE = [
  'import os, time',
  "print('CLOSE_THEN_SLEEP', flush=True)",
  "if os.name == 'nt':",
  '    import ctypes',
  "    k = ctypes.WinDLL('kernel32', use_last_error=True)",
  '    k.GetStdHandle.argtypes = [ctypes.c_uint32]',
  '    k.GetStdHandle.restype = ctypes.c_void_p',
  '    k.CloseHandle.argtypes = [ctypes.c_void_p]',
  '    for h in {k.GetStdHandle(-11 & 0xffffffff), k.GetStdHandle(-12 & 0xffffffff)}:',
  '        k.CloseHandle(h)',
  'else:',
  '    os.close(1)',
  '    os.close(2)',
  'time.sleep(30)',
  'os._exit(1)',
].join('\n');

const TERM_TEST_RUN_WHILE_QUEUED = (testRun) => [
  'import os, subprocess, sys, time',
  "clock = os.environ['MOUSECREW_MUTATE_CLOCK']",
  'def state():',
  "    with open(clock, encoding='utf-8') as handle:",
  '        return handle.read()',
  `child = subprocess.Popen([sys.executable, '-B', '-E', ${JSON.stringify(testRun)}, '--lane', 'normal', '--', sys.executable, '-c', 'raise SystemExit(1)'],`,
  '                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT)',
  'for raw in child.stdout:',
  "    if '排队（'.encode() in raw:",
  '        break',
  'else:',
  "    print('QUEUE_NEVER', flush=True)",
  '    sys.exit(5)',
  'before = state()',
  'child.terminate()',
  'child.wait(timeout=10)',
  "print('QUEUE_TERM before=%s rc=%s clock=%s' % (before, child.returncode, state()), flush=True)",
  'time.sleep(8)',
  'sys.exit(1)',
].join('\n');

async function reapOne(child, releasePath) {
  // node:test 的 child.on('close') 在子进程已退之后才登记就永不 resolve——等之前先问死了没
  const dead = () => child.exitCode !== null || child.signalCode !== null;
  const waitClosed = (ms) => (dead()
    ? Promise.resolve()
    : Promise.race([once(child, 'close'), new Promise(resolve => setTimeout(resolve, ms))]));
  if (releasePath) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try { fs.writeFileSync(releasePath, 'release'); } catch {}
      if (dead()) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  await waitClosed(5000);
  if (!dead()) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
  await waitClosed(5000);
}

const ROOT = path.resolve(__dirname, '..');
const TEST_RUN = path.join(ROOT, 'kit', 'tools', 'test-run.py');
const MUTATE = path.join(ROOT, 'kit', 'tools', 'mutate.py');
const { toolPython: PYTHON, spawnPath: PYTHON_PATH, flags: PYTHON_FLAGS, toolSkip: PYTHON_SKIP } = require('./system-python');
const { tmpdir, removeTree, waitFor, envFor } = require('./tool-test-run-windows-helpers');
const { readPid } = require('./read-pid');

function git(cwd, args, env) {
  const out = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout.trim();
}

function fixture(t) {
  const tmp = tmpdir(t, 'tool-mutate-wait-', false);
  const repo = path.join(tmp, 'repo');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(repo);
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(tmp, 'slots'));
  fs.writeFileSync(path.join(repo, 'f.txt'), 'alpha\nbeta\ndup\ndup\n');
  const env = {
    PATH: PYTHON_PATH, LANG: 'en_US.UTF-8', HOME: home,
    TMPDIR: path.join(tmp, 'tmpscene'),
    MOUSECREW_TEST_RUN_SLOT_DIR: path.join(tmp, 'slots'),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
  };
  fs.mkdirSync(env.TMPDIR);
  if (process.platform === 'win32') {
    env.PATH = [PYTHON_PATH].join(path.delimiter);
    Object.assign(env, { SystemRoot: process.env.SystemRoot, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: tmp, TMP: tmp });
  }
  for (const args of [['init', '-q'], ['add', 'f.txt'], ['commit', '-qm', 'init']]) {
    const out = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
  }
  // node:test 的 t.after 先登记先跑：收进程和删目录必须登记在同一个 after 里
  const tracked = [];
  t.after(async () => {
    for (const entry of tracked.splice(0)) await reapOne(entry.child, entry.release);
    await removeTree(tmp);
  });
  return {
    tmp, repo, home, env,
    file: path.join(repo, 'f.txt'),
    marks: path.join(home, '.cache', 'mousecrew-mutate'),
    track(child, release) { tracked.push({ child, release }); return child; },
  };
}

function runMutate(f, args) {
  return spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', MUTATE, ...args], { cwd: f.repo, env: f.env, encoding: 'utf8' });
}

function plantMark(f, targetFile, content = 'alpha\nbeta\ndup\ndup\n') {
  const key = require('crypto').createHash('sha1').update(targetFile).digest('hex').slice(0, 16);
  fs.mkdirSync(f.marks, { recursive: true });
  const tag = path.join(f.marks, `${key}.path`);
  fs.writeFileSync(tag, `${targetFile}\n`);
  fs.writeFileSync(path.join(f.marks, `${key}.orig`), content);
  return tag;
}

function slotHolder(f, topDir, extra = '', slot = 'slot-1.lock', release = null) {
  const code = [
    'import os, sys, time',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})`,
    'from lib import runlocks as r',
    `h = open(os.path.join(${JSON.stringify(f.env.MOUSECREW_TEST_RUN_SLOT_DIR)}, ${JSON.stringify(slot)}), 'a+')`,
    'r.locks_for_platform().flock(h.fileno(), r.locks_for_platform().LOCK_EX | r.locks_for_platform().LOCK_NB)',
    `r.remember(h, ${JSON.stringify(topDir)}, ${JSON.stringify(extra)})`,
    'print("READY", flush=True)',
    ...(release
      ? ['for _ in range(3000):', `    if os.path.exists(${JSON.stringify(release)}): break`, '    time.sleep(0.01)']
      : ['time.sleep(30)']),
  ].join('\n');
  const child = f.track(spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', code], { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'inherit'], detached: true }), release);
  child.ready = new Promise((resolve, reject) => {
    child.stdout.once('data', chunk => {
      if (chunk.toString().includes('READY')) resolve(); else reject(new Error('holder 打了别的：' + chunk));
    });
    child.once('exit', code => reject(new Error('holder 提前退了 ' + code)));
  });
  return child;
}


test('mutate：占位行指进这棵树的 test-run 拿着名额就先等，放掉才动手', { timeout: 120_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const f = fixture(t);
  const release = path.join(f.tmp, 'release-slot');
  const holder = slotHolder(f, fs.realpathSync(f.repo), '', 'slot-1.lock', release);
  await holder.ready;

  const before = Date.now();
  const mutChild = f.track(spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', MUTATE, 'f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', PYTHON, '-c', 'import sys; sys.exit(0)'],
    { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] }));
  let out = '';
  mutChild.stdout.on('data', chunk => { out += chunk; });
  mutChild.stderr.on('data', chunk => { out += chunk; });
  const mutClosed = once(mutChild, 'close');
  await waitFor(() => out.includes('先等这棵树上的 test-run 跑完再动手'), '等的时候没报出来：' + out);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'alpha\nbeta\ndup\ndup\n');
  await new Promise(resolve => setTimeout(resolve, Math.max(0, before + 3000 - Date.now())));
  assert.ok(mutChild.exitCode === null && mutChild.signalCode === null, `名额还占着就退了：${out}`);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'alpha\nbeta\ndup\ndup\n');
  fs.writeFileSync(release, 'release');
  const [mutCode] = await mutClosed;
  assert.ok(Date.now() - before >= 2500, `没有等就动手了：${out}`);
  assert.equal(mutCode, 1, out);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'alpha\nbeta\ndup\ndup\n');

  const f2 = fixture(t);
  const release2 = path.join(f2.tmp, 'release-slot');
  const holder2 = slotHolder(f2, fs.realpathSync(f2.repo), 'root', 'slot-1.lock', release2);
  await holder2.ready;
  const mut2 = f2.track(spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', MUTATE, 'f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', PYTHON, '-c', 'import sys; sys.exit(0)'],
    { cwd: f2.repo, env: f2.env, stdio: ['ignore', 'pipe', 'pipe'] }), release2);
  const mut2Closed = once(mut2, 'close');
  let out2 = '';
  mut2.stdout.on('data', chunk => { out2 += chunk; });
  mut2.stderr.on('data', chunk => { out2 += chunk; });
  await waitFor(() => out2.includes('先等这棵树上的 test-run 跑完再动手'), '占位行带 root 时等的时候没报出来：' + out2);
  fs.writeFileSync(release2, 'release');
  const [mut2Code] = await mut2Closed;
  assert.equal(mut2Code, 1, out2);
});

test('mutate：占位行指别的树不等（POSIX）；等的时候 TERM 退 2、文件没动、条子清掉', { skip: process.platform === 'win32', timeout: 120_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const f = fixture(t);
  const elsewhere = path.join(f.tmp, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const holder = slotHolder(f, fs.realpathSync(elsewhere));
  await holder.ready;
  let out = runMutate(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', PYTHON, '-c', 'import sys; sys.exit(0)']);
  assert.doesNotMatch(out.stdout, /先等这棵树上的 test-run/);
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'alpha\nbeta\ndup\ndup\n');

  const f2 = fixture(t);
  const release2 = path.join(f2.tmp, 'release');
  f2.track(spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c',
    WAIT_RELEASE(release2)],
    { cwd: f2.repo, env: f2.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }), release2);
  await waitFor(() => {
      try {
        return fs.readdirSync(f2.env.MOUSECREW_TEST_RUN_SLOT_DIR)
          .some(name => name.startsWith('slot-') && name.endsWith('.lock')
            && fs.readFileSync(path.join(f2.env.MOUSECREW_TEST_RUN_SLOT_DIR, name), 'utf8').includes(fs.realpathSync(f2.repo)));
      } catch { return false; }
    }, 'test-run 的占位行没落下来', 3000);
    const child = f2.track(spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', MUTATE, 'f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', PYTHON, '-c', 'import sys; sys.exit(0)'],
      { cwd: f2.repo, env: f2.env, stdio: ['ignore', 'pipe', 'pipe'] }));
    const childClosed = once(child, 'close');
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    await waitFor(() => output.includes('先等这棵树上的 test-run'), '等的时候没报出来：' + output, 3000);
    child.kill('SIGTERM');
    const [code] = await childClosed;
    assert.equal(code, 2, output);
    assert.match(output, /⏹ 被打断了/);
    assert.equal(fs.readFileSync(f2.file, 'utf8'), 'alpha\nbeta\ndup\ndup\n');
    assert.deepEqual(fs.existsSync(f2.marks) ? fs.readdirSync(f2.marks) : [], [], '等的时候被打断留了自己的条子');
});

test('mutate：这棵树上另一发没放回去的条子就退 2；指别的树的只报 ⚠️ 照旧跑', { timeout: 60_000 }, (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const f = fixture(t);
  const otherFile = path.join(f.repo, 'other.txt');
  fs.writeFileSync(otherFile, 'mutated\n');
  plantMark(f, fs.realpathSync(otherFile));
  const out = runMutate(f, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', PYTHON, '-c', 'import sys; sys.exit(0)']);
  assert.equal(out.status, 2, out.stdout + out.stderr);
  assert.match(out.stdout, /这棵树上还有一发变异没放回去/);
  assert.match(out.stdout, /other\.txt/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'alpha\nbeta\ndup\ndup\n');
  const otherKey = require('crypto').createHash('sha1').update(fs.realpathSync(otherFile)).digest('hex').slice(0, 16);
  const left = fs.readdirSync(f.marks).filter(name => !name.startsWith(otherKey));
  assert.deepEqual(left, [], '自己的条子留下了');

  const f2 = fixture(t);
  const anotherTree = path.join(f2.tmp, 'another');
  fs.mkdirSync(anotherTree);
  const file2 = path.join(anotherTree, 'x.txt');
  fs.writeFileSync(file2, 'mutated\n');
  plantMark(f2, fs.realpathSync(file2), 'mutated\n');
  const out2 = runMutate(f2, ['f.txt', '--from', 'alpha', '--to', 'ALPHA', '--', PYTHON, '-c', 'import sys; sys.exit(0)']);
  assert.equal(out2.status, 1, out2.stdout + out2.stderr);
  assert.match(out2.stdout, /另一个文件还留着没还原完的条子/);
});

test('test-run：这棵树的变异条子：锁外先等、拿锁后再看到就放锁重排、自己的条子不等', { timeout: 120_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const f = fixture(t);
  const tag = plantMark(f, fs.realpathSync(f.file));
  const marker = path.join(f.tmp, 'started');
  const args = [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', `open(${JSON.stringify(marker)},'w').write('x')`];
  const child = f.track(spawn(PYTHON, args, { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] }));
  const childClosed = once(child, 'close');
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  await new Promise(resolve => setTimeout(resolve, 3000));
  assert.ok(!fs.existsSync(marker), '条子还在就把命令起了');
  fs.rmSync(tag);
  const [code] = await childClosed;
  assert.equal(code, 0, output);
  assert.ok(fs.existsSync(marker));

  const f2 = fixture(t);
  const tag2 = plantMark(f2, fs.realpathSync(f2.file));
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c',
    'import os; print("tag=" + os.environ.get("MOUSECREW_MUTATE_TAG", "none"))'],
    { cwd: f2.repo, env: { ...f2.env, MOUSECREW_MUTATE_TAG: tag2 }, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.doesNotMatch(out.stdout, /先等这棵树上的变异/);
  assert.match(out.stdout, /tag=none/);

  const f3 = fixture(t);
  const rundone = path.join(f3.tmp, 'rundone');
  const holdFile = path.join(f3.tmp, 'hold');
  const command = ['--', PYTHON, '-c', `open(${JSON.stringify(rundone)},'w').write('x')`];
  const fakeTag = path.join(f3.marks, 'ffffffffffffffff.path');
  fs.writeFileSync(holdFile, 'hold');
  const probe = [
    'import importlib.util, os, sys',
    `spec = importlib.util.spec_from_file_location('tr', ${JSON.stringify(TEST_RUN)})`,
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'mod.LOCK_TRY_SECONDS = 0.05',
    'real_pending = mod.pending_marks',
    'state = {"in_wait": False, "fired": False}',
    'fake = [(' + JSON.stringify(fakeTag) + ', ' + JSON.stringify(fakeTag.replace(/\.path$/, '.orig')) + ', ' + JSON.stringify(fs.realpathSync(f3.file)) + ')]',
    `hold = ${JSON.stringify(holdFile)}`,
    'def pending(top, own):',
    '    if state["in_wait"]:',
    '        return fake if os.path.exists(hold) else real_pending(top, own)',
    '    if not state["fired"]:',
    '        state["fired"] = True',
    '        return fake',
    '    return real_pending(top, own)',
    'mod.pending_marks = pending',
    'real_wait = mod.wait_marks',
    'def wait(top, own):',
    '    state["in_wait"] = True',
    '    try: return real_wait(top, own)',
    '    finally: state["in_wait"] = False',
    'mod.wait_marks = wait',
    `sys.argv = ['test-run'] + ${JSON.stringify(command)}`,
    'raise SystemExit(mod.main())',
  ].join('\n');
  const probeChild = f3.track(spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', probe], { cwd: f3.repo, env: f3.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }));
  const probeClosed = once(probeChild, 'close');
  let probeOut = '';
  probeChild.stdout.on('data', chunk => { probeOut += chunk; });
  probeChild.stderr.on('data', chunk => { probeOut += chunk; });
  await new Promise(resolve => setTimeout(resolve, 3000));
  const rival = f3.track(spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, ...command],
    { cwd: f3.repo, env: f3.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }));
  const rivalClosed = once(rival, 'close');
  let rivalOut = '';
  rival.stdout.on('data', chunk => { rivalOut += chunk; });
  rival.stderr.on('data', chunk => { rivalOut += chunk; });
  const [rivalCode] = await rivalClosed;
  assert.equal(rivalCode, 0, rivalOut);
  fs.rmSync(holdFile);
  const [probeCode] = await probeClosed;
  assert.equal(probeCode, 0, probeOut);
});

test('mutate：--timeout 不算命令里 test-run 排队的时间；不排队的照旧到点判没退；计时文件不留', { timeout: 120_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const f = fixture(t);
  // 让命令里的 test-run 排「同项目同命令」那把锁：另一棵树上同一条命令拿着它。那一份的名额放在另一个
  // 名额目录——Windows 上别人锁着的名额文件读不出占位行，mutate 动手前会当成这棵树上的先等着
  const other = path.join(f.tmp, 'other-tree');
  git(f.repo, ['worktree', 'add', '-q', '--detach', other], f.env);
  const otherSlots = path.join(f.tmp, 'other-slots');
  fs.mkdirSync(otherSlots);
  const release = path.join(f.tmp, 'release-command');
  const command = ['--', PYTHON, '-c', EXIT_ONE_AFTER_RELEASE(release)];
  const clocks = () => fs.readdirSync(f.env.TMPDIR).filter(name => name.startsWith('mousecrew-mutate-clock-'));
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const exited = child => child.exitCode !== null || child.signalCode !== null;

  const holder = f.track(spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, ...command],
    { cwd: other, env: { ...f.env, MOUSECREW_TEST_RUN_SLOT_DIR: otherSlots }, stdio: ['ignore', 'pipe', 'pipe'], detached: true }), release);
  const holderClosed = once(holder, 'close');
  let holderOut = '';
  holder.stdout.on('data', chunk => { holderOut += chunk; });
  holder.stderr.on('data', chunk => { holderOut += chunk; });
  for (const deadline = Date.now() + 15_000; ;) {
    if (Date.now() >= deadline) assert.fail('另一棵树上那份 15 秒没起命令：' + holderOut);
    if (exited(holder)) assert.fail('另一棵树上那份提前退了：' + holderOut);
    if (holderOut.includes('▶ 排队用了')) break;
    await sleep(20);
  }

  const queued = f.track(spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', MUTATE, 'f.txt', '--from', 'alpha', '--to', 'ALPHA', '--timeout', '6', '--',
    PYTHON, TEST_RUN, '--lane', 'normal', ...command],
    { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }), release);
  const queuedClosed = once(queued, 'close');
  let out = '';
  queued.stdout.on('data', chunk => { out += chunk; });
  queued.stderr.on('data', chunk => { out += chunk; });
  // mutate 的输出缓冲到退出才吐：认文件改上了变异——写完紧接着就起命令，--timeout 从这里算
  for (const deadline = Date.now() + 15_000; ;) {
    if (Date.now() >= deadline) assert.fail('15 秒里 mutate 没动手，文件：' + fs.readFileSync(f.file, 'utf8'));
    if (exited(queued)) assert.fail('mutate 没动手就退了：' + out);
    if (fs.readFileSync(f.file, 'utf8').startsWith('ALPHA')) break;
    await sleep(20);
  }
  const clockWords = () => clocks().map(name => {
    try { return fs.readFileSync(path.join(f.env.TMPDIR, name), 'utf8'); } catch { return ''; }
  });
  let queuedSeen = null;
  for (const until = Date.now() + 15_000; Date.now() < until && queuedSeen === null; await sleep(20)) {
    if (clockWords().includes('queued')) queuedSeen = Date.now();
  }
  assert.ok(!exited(queued), '排队时还没退：mutate 把排队算进了 --timeout\n' + out);
  assert.equal(clocks().length, 1, '排队时 TMPDIR 里该有一个计时文件');
  assert.ok(queuedSeen !== null, '15 秒里计时文件一直没写 queued：' + clockWords().join(','));
  // 命令约 7 秒后起跑，明显超 --timeout 的 6 秒：排队算进限时的话活不到起跑；探测到 queued
  // 本身有滞后，让排队那段多出几秒，命令起得比 release 晚就碰不到 2 秒墙那类边角
  await sleep(Math.max(0, queuedSeen + 7000 - Date.now()));
  fs.writeFileSync(release, 'release');
  await holderClosed;
  const [queuedCode] = await queuedClosed;
  assert.equal(queuedCode, 0, out);
  assert.match(out, /✅ 红了（退出码 1）/);
  const waited = out.match(/▶ 排队用了 (\d+\.\d) 秒（不算进 --secs）/);
  assert.ok(waited && Number(waited[1]) >= 3, out);
  assert.match(out, /用时 {4}\d+\.\d 秒（其中 test-run 排队 \d+\.\d 秒，不算进 --timeout）/);

  const started = Date.now();
  const sleeper = f.track(spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', MUTATE, 'f.txt', '--from', 'alpha', '--to', 'ALPHA', '--timeout', '2', '--',
    PYTHON, TEST_RUN, '--', PYTHON, '-c', 'import time; time.sleep(30)'],
    { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }));
  const sleeperClosed = once(sleeper, 'close');
  let sleeperOut = '';
  sleeper.stdout.on('data', chunk => { sleeperOut += chunk; });
  sleeper.stderr.on('data', chunk => { sleeperOut += chunk; });
  const [sleeperCode] = await sleeperClosed;
  assert.ok(Date.now() - started < 20_000, `不排队的命令 20 秒内没判到点：${sleeperOut}`);
  assert.equal(sleeperCode, 1, sleeperOut);
  assert.match(sleeperOut, /⏱ 到点没退（2 秒）/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'alpha\nbeta\ndup\ndup\n');
  assert.deepEqual(clocks(), [], '计时文件留在了 TMPDIR');
});

test('mutate：命令先关了输出、还没退，--timeout 照样到点判没退', { timeout: 60_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const f = fixture(t);
  const started = Date.now();
  const child = f.track(spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', MUTATE, 'f.txt', '--from', 'alpha', '--to', 'ALPHA', '--timeout', '3', '--',
    PYTHON, '-c', CLOSE_OUTPUT_THEN_EXIT_ONE],
    { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }));
  const closed = once(child, 'close');
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { out += chunk; });
  const [code] = await closed;
  const seconds = (Date.now() - started) / 1000;
  assert.match(out, /CLOSE_THEN_SLEEP/, '命令没起来');
  assert.equal(code, 1, `输出关了以后 mutate 没照常计时：${out}`);
  assert.match(out, /⏱ 到点没退（3 秒）/);
  assert.ok(seconds < 20, `等命令睡完才判（${seconds} 秒）：${out}`);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'alpha\nbeta\ndup\ndup\n');
  assert.deepEqual(fs.readdirSync(f.env.TMPDIR).filter(name => name.startsWith('mousecrew-mutate-clock-')), [], '计时文件留在了 TMPDIR');
});

test('mutate：命令里的 test-run 排队时被 TERM，计时文件写回在跑，之后的时间照算 --timeout（POSIX）', { skip: process.platform === 'win32', timeout: 60_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const f = fixture(t);
  const elsewhere = path.join(f.tmp, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const release = path.join(f.tmp, 'release-slots');
  const holders = ['slot-1.lock', 'slot-2.lock'].map(slot => slotHolder(f, fs.realpathSync(elsewhere), '', slot, release));
  await Promise.all(holders.map(holder => holder.ready));
  const chain = path.join(f.tmp, 'term-queued-test-run.py');
  fs.writeFileSync(chain, TERM_TEST_RUN_WHILE_QUEUED(TEST_RUN));

  const started = Date.now();
  const child = f.track(spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', MUTATE, 'f.txt', '--from', 'alpha', '--to', 'ALPHA', '--timeout', '3', '--',
    PYTHON, chain],
    { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }));
  const closed = once(child, 'close');
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { out += chunk; });
  const [code] = await closed;
  const seconds = (Date.now() - started) / 1000;
  assert.equal(code, 1, `test-run 排队时被 TERM 以后 mutate 没照常计时：${out}`);
  assert.match(out, /⏱ 到点没退（3 秒）/);
  assert.match(out, /QUEUE_TERM before=queued rc=-15 clock=running/);
  assert.ok(seconds < 10, `等命令睡完才判（${seconds} 秒）：${out}`);
  assert.equal(fs.readFileSync(f.file, 'utf8'), 'alpha\nbeta\ndup\ndup\n');
  assert.deepEqual(fs.readdirSync(f.env.TMPDIR).filter(name => name.startsWith('mousecrew-mutate-clock-')), [], '计时文件留在了 TMPDIR');
});

test('整条：mutate 的测试命令走 test-run 卡着不退时，另起的 test-run 读到原文', { skip: process.platform === 'win32', timeout: 120_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const f = fixture(t);
  const release = path.join(f.tmp, 'release');
  const readback = path.join(f.tmp, 'readback');
  const mutate = f.track(spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', MUTATE, 'f.txt', '--from', 'alpha', '--to', 'ALPHA', '--',
    PYTHON, TEST_RUN, '--', PYTHON, '-c', WAIT_RELEASE(release)],
    { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }), release);
  const mutateClosed = once(mutate, 'close');
  let mutateOut = '';
  mutate.stdout.on('data', chunk => { mutateOut += chunk; });
  mutate.stderr.on('data', chunk => { mutateOut += chunk; });
  let otherClosed;
  let otherOut = '';
  await waitFor(() => fs.readFileSync(f.file, 'utf8').startsWith('ALPHA'), '变异没打上：' + mutateOut, 3000);
  const other = f.track(spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--',
    'sh', '-c', `cat ${shellQuote(f.file)} > ${shellQuote(readback)}`],
    { cwd: f.repo, env: f.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }));
  otherClosed = once(other, 'close');
  other.stdout.on('data', chunk => { otherOut += chunk; });
  other.stderr.on('data', chunk => { otherOut += chunk; });
  await new Promise(resolve => setTimeout(resolve, 3000));
  assert.ok(!fs.existsSync(readback), '变异还在就把命令起了');
  fs.writeFileSync(release, 'release');
  const [mutateCode] = await mutateClosed;
  assert.equal(mutateCode, 1, mutateOut);
  const [otherCode] = await otherClosed;
  assert.equal(otherCode, 0, otherOut);
  assert.equal(fs.readFileSync(readback, 'utf8'), 'alpha\nbeta\ndup\ndup\n');
});

