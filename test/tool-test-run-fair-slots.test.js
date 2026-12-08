const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const perms = require('./permission-fixture');

const ROOT = path.resolve(__dirname, '..');
const TEST_RUN = path.join(ROOT, 'kit', 'tools', 'test-run.py');
const { toolPython: PYTHON, spawnPath: PYTHON_PATH, flags: PYTHON_FLAGS, toolSkip: PYTHON_SKIP } = require('./system-python');
const BASE_ENV = { PATH: PYTHON_PATH, LANG: 'en_US.UTF-8' };

function tmpdir(t, prefix = 'tool-test-run-fair-', cleanup = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (cleanup) t.after(() => removeTree(dir));
  return dir;
}

// 子进程可能到收尾那一刻还在目录里写东西，删早了是 ENOTEMPTY；有上限地重试到真删掉。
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

// 按墙钟等（不是数轮数）：忙的时候一轮 setTimeout 远不止 20ms。
async function waitFor(check, message, turns = 500) {
  for (let i = 0; i < turns; i += 1) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(message);
}

// 每份一个自己的仓（免得撞同仓同命令那道锁）、一个自己的 TMPDIR；名额目录共用一份临时目录，
// 不碰 /tmp 上真在用的那个。
function makeScene(t, count) {
  const tmp = tmpdir(t, 'tool-test-run-fair-', false);
  const env = {
    ...BASE_ENV,
    HOME: path.join(tmp, 'outer-home'),
    TMPDIR: path.join(tmp, 'locks'),
    MOUSECREW_TEST_RUN_SLOT_DIR: path.join(tmp, 'slots'),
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

function holdScript(release, marker, abort) {
  return [
    'import os,time',
    `open(${JSON.stringify(marker)},'w').write(str(os.getpid()))`,
    `while not os.path.exists(${JSON.stringify(release)}) and not os.path.exists(${JSON.stringify(abort)}): time.sleep(0.01)`,
  ].join('\n');
}

function startRun(t, scene, index) {
  const repo = scene.repos[index];
  const releasePath = path.join(repo, 'release');
  const marker = path.join(repo, 'started');
  const child = spawn(
    PYTHON,
    [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', holdScript(releasePath, marker, scene.abort)],
    {
      cwd: repo,
      env: { ...scene.env, TMPDIR: fs.mkdtempSync(path.join(scene.tmp, `tmp-${index}-`)) },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const run = { child, output: '', marker, release: releasePath };
  child.stdout.on('data', chunk => { run.output += chunk; });
  child.stderr.on('data', chunk => { run.output += chunk; });
  run.closed = once(child, 'close');
  scene.releases.push(() => fs.writeFileSync(releasePath, 'release'));
  scene.processes.push(run);
  return run;
}

const started = run => fs.existsSync(run.marker);
const release = run => fs.writeFileSync(run.release, 'release');
const queueEntriesLeft = scene => fs.readdirSync(scene.env.MOUSECREW_TEST_RUN_SLOT_DIR)
  .filter(name => /^queue-\d{12}\.wait$/.test(name));

// 名额那几句提示里「排队」那行的形状（同仓同命令那道排队是另一句，这里只认名额这道）
const SLOT_QUEUE_LINE = '排队（整台机器同时只跑 2 份）';

// 拿产品自己的 take_queue_entry 挂一个真号、就一直锁着它：测试要「队首还站着一个人、他又不去
// 拿名额」这种确定的状态，好在放名额那一刻判出先后。撤号和产品里一样走 drop_queue_entry。
async function parkedTicket(t, scene) {
  const dir = tmpdir(t, 'tool-test-run-parked-');
  const parked = path.join(dir, 'parked');
  const unpark = path.join(dir, 'unpark');
  const script = [
    'import importlib.util, os, sys, time',
    `spec = importlib.util.spec_from_file_location('testrun', ${JSON.stringify(TEST_RUN)})`,
    'module = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    "fcntl = module.WindowsLocks if os.name == 'nt' else __import__('fcntl')",
    "number, path, handle = module.take_queue_entry(os.environ['MOUSECREW_TEST_RUN_SLOT_DIR'], fcntl)",
    `open(${JSON.stringify(parked)}, 'w').write(str(number))`,
    `while not os.path.exists(${JSON.stringify(unpark)}) and not os.path.exists(${JSON.stringify(scene.abort)}): time.sleep(0.01)`,
    'module.drop_queue_entry(path, handle)',
  ].join('\n');
  const child = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', script], {
    cwd: dir,
    env: scene.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const closed = once(child, 'close');
  scene.releases.push(() => fs.writeFileSync(unpark, 'unpark'));
  scene.processes.push({ child, closed });
  await waitFor(() => fs.existsSync(parked), '队首那个挂号没挂上：' + output);
  return { child, closed, release: () => fs.writeFileSync(unpark, 'unpark') };
}

// 每一份跑着的命令自己写 started-<pid>、等 release-<pid>：命令原文一样（「再发一份同样的」才真
// 走同仓同命令那道锁），测试能一份一份地数、一份一份地放行，不靠墙钟先后。
function gatedRun(t, scene, index) {
  const repo = scene.repos[index];
  const script = [
    'import os,time',
    'pid = os.getpid()',
    `open(os.path.join(${JSON.stringify(repo)}, 'started-%d' % pid),'w').write(str(pid))`,
    `while not os.path.exists(os.path.join(${JSON.stringify(repo)}, 'release-%d' % pid)) and not os.path.exists(${JSON.stringify(scene.abort)}): time.sleep(0.01)`,
  ].join('\n');
  const child = spawn(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', script], {
    cwd: repo,
    // TMPDIR 跟场景共用：同仓同命令那道锁就放在它底下的 mousecrew-test-run-locks 里，换一个
    // TMPDIR 就是各锁各的，同仓同命令根本不会撞上
    env: scene.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const run = { child, output: '' };
  child.stdout.on('data', chunk => { run.output += chunk; });
  child.stderr.on('data', chunk => { run.output += chunk; });
  run.closed = once(child, 'close');
  scene.releases.push(() => {
    for (const pid of startedPids(scene, index)) releasePid(scene, index, pid);
  });
  scene.processes.push(run);
  return run;
}

const startedPids = (scene, index) => fs.readdirSync(scene.repos[index])
  .filter(name => /^started-\d+$/.test(name))
  .map(name => Number(name.slice('started-'.length)))
  .sort((a, b) => a - b);

const releasePid = (scene, index, pid) =>
  fs.writeFileSync(path.join(scene.repos[index], `release-${pid}`), 'release');

test('排名额：先来后到，后面的不插队', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const scene = makeScene(t, 6);
  const holders = [startRun(t, scene, 0), startRun(t, scene, 1)];
  await waitFor(() => started(holders[0]) && started(holders[1]), '两个占名额的没起来');

  const waiters = [];
  for (const index of [2, 3, 4, 5]) {
    const waiter = startRun(t, scene, index);
    waiters.push(waiter);
    await waitFor(() => waiter.output.includes('排队（'), `第 ${index} 份没报排队`);
  }
  // 名额那几句提示的形状照旧（老测试只看有没有「排队/排到了/还在排」，这里把名额那几句钉住）
  assert.match(waiters[0].output, /排队（整台机器同时只跑 2 份），正在跑的：名额 \d：/);
  for (const waiter of waiters) assert.ok(!started(waiter), '名额没放，排着的先起了');

  release(holders[0]);
  await waitFor(() => started(waiters[0]), '放掉一个名额，排最前那个没接上');
  for (const waiter of waiters.slice(1)) assert.ok(!started(waiter), '后面的插到了前面');

  release(waiters[0]);
  await waitFor(() => started(waiters[1]), '第一份跑完，第二份没接上');
  assert.ok(!started(waiters[2]) && !started(waiters[3]), '第三、第四份插到了前面');

  release(holders[1]);
  await waitFor(() => started(waiters[2]), '第二个名额放掉，第三份没接上');
  assert.ok(!started(waiters[3]), '第四份插到了第三份前面');

  release(waiters[1]);
  release(waiters[2]);
  await waitFor(() => started(waiters[3]), '最后一份没拿到名额');
  release(waiters[3]);

  const codes = (await Promise.all([...holders, ...waiters].map(run => run.closed))).map(([code]) => code);
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0], '跑完的都是 0');
  await waitFor(() => queueEntriesLeft(scene).length === 0, '跑完以后还剩着挂号文件');
});

test('排名额：占名额的跑完以后紧接着再发一条同样的（同仓同命令），那一条排到队尾', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const scene = makeScene(t, 3);
  const occupants = [gatedRun(t, scene, 0), gatedRun(t, scene, 1)];
  await waitFor(() => startedPids(scene, 0).length === 1 && startedPids(scene, 1).length === 1,
    '两个占名额的没起来');

  // 队首先坐一个真挂号（拿产品自己的 take_queue_entry 挂的，活着、不去拿名额）：空出名额那一刻
  // 谁先拿到，本来取决于两份进程谁先轮询；有了它，先来后到就是可判定的，不用看墙钟。
  const park = await parkedTicket(t, scene);
  const early = gatedRun(t, scene, 2);
  await waitFor(() => early.output.includes(SLOT_QUEUE_LINE), '先排着的那份没报排队');

  // 同仓同命令那道锁确实在同一处
  const repoLocks = process.platform === 'win32'
    ? path.join(scene.env.USERPROFILE, '.cache', 'mousecrew-test-run-locks')
    : path.join(scene.env.TMPDIR, 'mousecrew-test-run-locks');
  await waitFor(() => fs.existsSync(repoLocks) && fs.readdirSync(repoLocks).length === 3,
    '同仓同命令那道锁没落在场景共用的目录里（三个仓该有三把）：'
      + (fs.existsSync(repoLocks) ? fs.readdirSync(repoLocks).join(' ') : '目录都没有'));

  // 占着名额的那份跑完（等它真的退出去：名额锁和同仓锁都放掉了），紧接着再发一份一模一样的。
  // 重发的那份上回跑过且跑得快 ⇒ 认成小份，普通队位置照挂、但直接走快车道起跑（不占空出来
  // 的那个普通名额）：这一格钉的「排到队尾」是普通队里的位置，快车道的起点不动这个名次。
  const firstPid = startedPids(scene, 0)[0];
  releasePid(scene, 0, firstPid);
  const [occupantCode] = await occupants[0].closed;
  assert.equal(occupantCode, 0, '占名额的那份没跑完就退出了：' + occupants[0].output);
  const again = gatedRun(t, scene, 0);
  await waitFor(() => startedPids(scene, 0).length === 2, '紧接着又发的那份没从快车道起来：' + again.output);
  assert.match(again.output, /快车道：上回/, '紧接着又发的那份该走快车道：' + again.output);

  park.release();
  // 空出来的名额归先排着的；重发的那份在快车道上、不抢这个名额
  await waitFor(() => startedPids(scene, 2).length === 1, '空出来的名额没归先排着的：' + early.output);

  releasePid(scene, 2, startedPids(scene, 2)[0]);
  releasePid(scene, 0, startedPids(scene, 0).find(pid => pid !== firstPid));
  releasePid(scene, 1, startedPids(scene, 1)[0]);

  const codes = (await Promise.all([...occupants, early, again].map(run => run.closed))).map(([code]) => code);
  assert.deepEqual(codes, [0, 0, 0, 0], '跑完的都是 0');
  await waitFor(() => queueEntriesLeft(scene).length === 0, '跑完以后还剩着挂号文件');
});

test('排名额：撤号撤到一半被打断、撤完号以后再出错，都不删别人后面挂的号', { timeout: 60_000 }, (t) => {
  if (process.platform === 'win32') return t.skip('此测试针对 POSIX 的 unlink 后 close 前的撤号顺序');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const scene = makeScene(t, 1);
  const slotsA = fs.mkdtempSync(path.join(scene.tmp, 'slots-a-'));
  const slotsB = fs.mkdtempSync(path.join(scene.tmp, 'slots-b-'));
  // 真临时目录、真 flock，走产品自己的 take_queue_entry / drop_queue_entry / slot_lock；
  // 两个窗口各来一遍：A = unlink 成功、close 之前被打断；B = 号撤完、remember 里抛错。
  // 两处都要：号只增不减，后来的人拿到的是新号（旧号不再发），旧主人哪个出口再按自己那个
  // 路径删一遍都删不到别人身上。
  const driver = [
    'import fcntl, importlib.util, os, sys',
    `spec = importlib.util.spec_from_file_location('testrun', ${JSON.stringify(TEST_RUN)})`,
    'module = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    'state = {}',
    '',
    'def membership(directory):',
    '    entry = module.take_queue_entry(directory, fcntl)',
    '    state[\'newcomer\'] = entry',
    '    print(\'newcomer registered: number %d\' % entry[0])',
    '',
    'def interrupted_between_unlink_and_close(directory):',
    '    # 我的号真删掉了、还没 close：退回点名的就是这个窗口',
    '    real_unlink = os.unlink',
    '    fired = []',
    '    def unlink_then_interrupt(path):',
    '        if fired:',
    '            return real_unlink(path)',
    '        fired.append(path)',
    "        state['withdrawn'] = int(os.path.basename(path)[6:-5])",
    '        real_unlink(path)',
    '        membership(directory)',
    '        raise KeyboardInterrupt(\'interrupted between unlink and close\')',
    '    os.unlink = unlink_then_interrupt',
    '    try:',
    '        module.slot_lock(os.environ[\'HOME\'], fcntl)',
    '        print(\'no interrupt: the hook did not run\')',
    '        return False',
    '    except KeyboardInterrupt:',
    '        return True',
    '    finally:',
    '        os.unlink = real_unlink',
    '',
    'def interrupted_after_ticket_was_withdrawn(directory):',
    '    # 号撤完了、句柄已关，之后 remember 抛错：上一版那个窗口',
    '    real_drop = module.drop_queue_entry',
    '    def dropping(path, handle):',
    "        state['withdrawn'] = int(os.path.basename(path)[6:-5])",
    '        return real_drop(path, handle)',
    '    module.drop_queue_entry = dropping',
    '    def broken_remember(handle, cwd, extra=\'\'):',
    '        membership(directory)',
    '        raise KeyboardInterrupt(\'interrupted after the ticket was withdrawn\')',
    '    module.remember = broken_remember',
    '    try:',
    '        module.slot_lock(os.environ[\'HOME\'], fcntl)',
    '        print(\'no interrupt: the hook did not run\')',
    '        return False',
    '    except KeyboardInterrupt:',
    '        return True',
    '',
    'def ticket_survives(name):',
    '    number, path, handle = state[\'newcomer\']',
    '    existing = os.path.exists(path)',
    '    still_held = False',
    '    if existing:',
    '        probe = open(path, \'a+\', encoding=\'utf-8\')',
    '        try:',
    '            fcntl.flock(probe.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)',
    '        except BlockingIOError:',
    '            still_held = True',
    '        finally:',
    '            probe.close()',
    "    never_reused = state['newcomer'][0] > state['withdrawn']",
    "    print('%s: newcomer ticket still there: %s, still locked: %s, number %d after the withdrawn %d: %s'",
    "          % (name, existing, still_held, state['newcomer'][0], state['withdrawn'], never_reused))",
    '    return existing and still_held and never_reused',
    '',
    'ok = True',
    'os.environ[\'MOUSECREW_TEST_RUN_SLOT_DIR\'] = os.environ[\'SLOTS_A\']',
    'ok = interrupted_between_unlink_and_close(os.environ[\'SLOTS_A\']) and ticket_survives(\'A unlink 之后 close 之前\') and ok',
    'os.environ[\'MOUSECREW_TEST_RUN_SLOT_DIR\'] = os.environ[\'SLOTS_B\']',
    'ok = interrupted_after_ticket_was_withdrawn(os.environ[\'SLOTS_B\']) and ticket_survives(\'B 撤完号以后 remember 里\') and ok',
    'if not ok:',
    '    print(\'a live newcomer lost its ticket to the earlier owner cleanup\')',
    '    sys.exit(1)',
  ].join('\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', driver], {
    cwd: scene.repos[0],
    env: { ...BASE_ENV, HOME: scene.tmp, SLOTS_A: slotsA, SLOTS_B: slotsB },
    encoding: 'utf8',
  });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /A unlink 之后 close 之前: newcomer ticket still there: True, still locked: True, number \d+ after the withdrawn \d+: True/);
  assert.match(out.stdout, /B 撤完号以后 remember 里: newcomer ticket still there: True, still locked: True, number \d+ after the withdrawn \d+: True/);
});

test('排名额：排队的人死了不堵队（kill -9 / TERM）', { timeout: 90_000 }, async (t) => {
  if (process.platform === 'win32') return t.skip('kill -9 和 TERM 的进程组语义仅适用于 POSIX');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const scene = makeScene(t, 6);
  const holders = [startRun(t, scene, 0), startRun(t, scene, 1)];
  await waitFor(() => started(holders[0]) && started(holders[1]), '两个占名额的没起来');

  const waiters = [];
  for (const index of [2, 3, 4]) {
    const waiter = startRun(t, scene, index);
    waiters.push(waiter);
    await waitFor(() => waiter.output.includes('排队（'), `第 ${index} 份没报排队`);
  }
  const [first, middle, last] = waiters;

  first.child.kill('SIGKILL');
  const [, firstSignal] = await first.closed;
  assert.equal(firstSignal, 'SIGKILL');
  middle.child.kill('SIGTERM');
  const [, middleSignal] = await middle.closed;
  assert.equal(middleSignal, 'SIGTERM');
  assert.ok(!started(first) && !started(middle), '死掉的那两份不该起命令');

  release(holders[0]);
  await waitFor(() => started(last), '前面两个人没了，排最后的没接上');
  // 死人留下的挂号文件由后来的人顺手清掉，不攒着
  await waitFor(() => queueEntriesLeft(scene).length === 0, '死人的挂号文件还留着');

  release(last);
  release(holders[1]);
  const codes = (await Promise.all([holders[0], holders[1], last].map(run => run.closed))).map(([code]) => code);
  assert.deepEqual(codes, [0, 0, 0], '跑完的都是 0');
});

test('排名额：Windows 控制台 Ctrl-Break 撤号且不启动命令', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 90000 }, (t) => {
  const scene = makeScene(t, 1);
  const marker = path.join(scene.tmp, 'should-not-run');
  const code = [
    'import ctypes,msvcrt,os,subprocess,sys,time',
    'slots=os.environ["MOUSECREW_TEST_RUN_SLOT_DIR"]',
    'locks=[]',
    'for i in (1,2):',
    '  f=open(os.path.join(slots,"slot-%d.lock"%i),"a+")',
    '  msvcrt.locking(f.fileno(),msvcrt.LK_NBLCK,1);locks.append(f)',
    'si=subprocess.STARTUPINFO();si.dwFlags |= subprocess.STARTF_USESHOWWINDOW;si.wShowWindow=0',
    `cmd=[sys.executable,${JSON.stringify(TEST_RUN)},'--',sys.executable,'-c',${JSON.stringify(`open(${JSON.stringify(marker)},'w').write('started')`)}]`,
    'p=subprocess.Popen(cmd,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,creationflags=subprocess.CREATE_NEW_CONSOLE|subprocess.CREATE_NEW_PROCESS_GROUP,startupinfo=si)',
    'try:',
    '  deadline=time.monotonic()+20',
    '  def tickets(): return [n for n in os.listdir(slots) if n.startswith("queue-") and n.endswith(".wait")]',
    '  while not tickets() and p.poll() is None and time.monotonic()<deadline: time.sleep(0.05)',
    '  if not tickets(): raise RuntimeError("排队者未挂号")',
    '  k=ctypes.WinDLL("kernel32",use_last_error=True);k.FreeConsole()',
    '  if not k.AttachConsole(p.pid): raise OSError(ctypes.get_last_error(),"AttachConsole")',
    '  if not k.SetConsoleCtrlHandler(None,True): raise OSError(ctypes.get_last_error(),"SetConsoleCtrlHandler")',
    '  if not k.GenerateConsoleCtrlEvent(1,p.pid): raise OSError(ctypes.get_last_error(),"GenerateConsoleCtrlEvent")',
    '  output,_=p.communicate(timeout=30)',
    '  print("EXIT=%s TICKETS=%s MARKER=%s"%(p.returncode,len(tickets()),os.path.exists(sys.argv[1])))',
    '  for f in locks: f.close()',
    '  locks=[]',
    `  next=subprocess.run([sys.executable,${JSON.stringify(TEST_RUN)},'--',sys.executable,'-c','pass'],capture_output=True,timeout=30)`,
    '  with open(os.path.join(slots,"queue-counter")) as f: counter=int(f.read())',
    '  print("NEXT=%s COUNTER=%s"%(next.returncode,counter))',
    'finally:',
    '  for f in locks: f.close()',
    '  if p.poll() is None:',
    '    try: p.communicate(timeout=30)',
    '    except subprocess.TimeoutExpired: p.kill();p.wait()',
  ].join('\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', code, marker], {
    cwd: scene.repos[0], env: scene.env, encoding: 'utf8', timeout: 85000,
  });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /EXIT=130 TICKETS=0 MARKER=False/);
  assert.match(out.stdout, /NEXT=0 COUNTER=2/);
});

test('排名额：Windows 被强收的排队者不堵住后面的人', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 90000 }, async (t) => {
  const scene = makeScene(t, 4);
  const holders = [startRun(t, scene, 0), startRun(t, scene, 1)];
  await waitFor(() => started(holders[0]) && started(holders[1]), '两个占名额的没起来');
  const dead = startRun(t, scene, 2);
  await waitFor(() => dead.output.includes(SLOT_QUEUE_LINE), '被收的排队者没排上');
  const next = startRun(t, scene, 3);
  await waitFor(() => next.output.includes(SLOT_QUEUE_LINE), '后一个排队者没排上');
  dead.child.kill('SIGKILL');
  await dead.closed;
  assert.equal(started(dead), false, '被收的排队者不应启动命令');
  release(holders[0]);
  await waitFor(() => started(next), '死人的挂号挡住了后一个');
  await waitFor(() => queueEntriesLeft(scene).length === 0, '死人的挂号没有清理');
  release(next);
  release(holders[1]);
  const codes = (await Promise.all([...holders, next].map(run => run.closed))).map(([code]) => code);
  assert.deepEqual(codes, [0, 0, 0]);
});

test('排名额：空出两个名额、排着两份，两份都拿到', { timeout: 90_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const scene = makeScene(t, 12);
  const first = [startRun(t, scene, 0), startRun(t, scene, 1)];
  await waitFor(() => started(first[0]) && started(first[1]), '两个占名额的没起来');
  const waiting = [];
  for (const index of [2, 3]) {
    const waiter = startRun(t, scene, index);
    waiting.push(waiter);
    await waitFor(() => waiter.output.includes('排队（'), '排着的那份没报排队');
  }

  // 一个名额一个名额地空：先空的归排最前那个，后空的归下一个（拿到名额的人要立刻从队里撤号）
  release(first[0]);
  await waitFor(() => started(waiting[0]), '第一个名额空出来，排最前那个没接上：' + waiting[0].output + ' || 第二份：' + waiting[1].output);
  assert.ok(!started(waiting[1]), '第二份抢在了前面');
  release(first[1]);
  await waitFor(() => started(waiting[1]), '第二个名额空出来，第二份没接上');
  release(waiting[0]);
  release(waiting[1]);

  // 两个名额同时空出：两份都要起得来
  const second = [startRun(t, scene, 6), startRun(t, scene, 7)];
  await waitFor(() => started(second[0]) && started(second[1]), '后一组占名额的没起来');
  const both = [];
  for (const index of [8, 9]) {
    const waiter = startRun(t, scene, index);
    both.push(waiter);
    await waitFor(() => waiter.output.includes('排队（'), '后一组排着的没报排队');
  }
  release(second[0]);
  release(second[1]);
  await waitFor(() => started(both[0]) && started(both[1]), '两个名额同时空出，两份没都拿到');
  release(both[0]);
  release(both[1]);

  const codes = (await Promise.all([...first, ...waiting, ...second, ...both].map(run => run.closed)))
    .map(([code]) => code);
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0, 0, 0], '跑完的都是 0');
  // 拿到名额就撤自己的号：八份都跑完了，队里不该还留着谁还没撤的挂号
  await waitFor(() => queueEntriesLeft(scene).length === 0, '八份都跑完了，队里还剩着挂号文件');
});

test('排名额：目录里有不认识的文件、有死人的挂号，照常排并顺手清掉死人的', { timeout: 60_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const scene = makeScene(t, 1);
  const slots = scene.env.MOUSECREW_TEST_RUN_SLOT_DIR;
  fs.writeFileSync(path.join(slots, 'notes.txt'), 'notes\n');
  const dead = path.join(slots, 'queue-000000000001.wait');
  fs.writeFileSync(dead, '');

  const run = startRun(t, scene, 0);
  await waitFor(() => started(run), '目录里有不认识的文件时没能拿到名额');
  assert.doesNotMatch(run.output, /排队（/, '死人的挂号被当了活人，白白排了一次');
  await waitFor(() => !fs.existsSync(dead), '死人的挂号文件没被清掉');
  assert.ok(fs.existsSync(path.join(slots, 'notes.txt')), '不认识的文件被动了');
  release(run);
  const [code] = await run.closed;
  assert.equal(code, 0, run.output);
});

test('排名额：名额目录建不出来、写不进去就报错退出，说清是哪个目录', (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const tmp = tmpdir(t);
  const locks = path.join(tmp, 'locks');
  fs.mkdirSync(locks);
  const blocker = path.join(tmp, 'blocker');
  fs.writeFileSync(blocker, 'x');
  const runIn = slotDir => spawnSync(
    PYTHON,
    [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--', PYTHON, '-c', 'print("命令跑了")'],
    { cwd: tmp, env: { ...BASE_ENV, HOME: tmp, TMPDIR: locks, MOUSECREW_TEST_RUN_SLOT_DIR: slotDir,
      ...(process.platform === 'win32' ? { USERPROFILE: tmp, TEMP: locks, TMP: locks, SystemRoot: process.env.SystemRoot } : {}) }, encoding: 'utf8' },
  );

  const unusable = path.join(blocker, 'slots');
  let out = runIn(unusable);
  assert.equal(out.status, 2, out.stdout + out.stderr);
  assert.match(out.stderr, /名额目录/);
  assert.ok(out.stderr.includes(unusable), out.stderr);
  assert.doesNotMatch(out.stdout, /命令跑了/);

  const readonly = path.join(tmp, 'readonly-slots');
  fs.mkdirSync(readonly);
  perms.restricting(readonly, 0o500, 0o700, () => {
    out = runIn(readonly);
    assert.equal(out.status, 2, out.stdout + out.stderr);
    assert.match(out.stderr, /写不进去/);
    assert.ok(out.stderr.includes(readonly), out.stderr);
    assert.doesNotMatch(out.stdout, /命令跑了/);
  });
});

test('排名额：取号时柜台写到一半被打断，柜台里还是完整的旧号、撤过的号不再发', { timeout: 60_000 }, (t) => {
  if (process.platform === 'win32') return t.skip('此测试注入 POSIX flock 和 POSIX 撤号顺序');
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  const scene = makeScene(t, 1);
  const slotsA = path.join(scene.tmp, 'slots-counter-a');
  const slotsB = path.join(scene.tmp, 'slots-counter-b');
  fs.mkdirSync(slotsA);
  fs.mkdirSync(slotsB);
  // 两个打断点，各在一个干净的号目录里：A = 柜台刚被 open(...,'w') 截断、还没写进去；
  // B = .new 写完了、还没换上去。两处都要：柜台里还是一行完整的旧号（⛔ 空的、半截的），
  // 接着来取号的人拿到比旧号大的号——撤过的号不会因为柜台被读成 0 再发一次。
  // 号目录里先有一个撤掉的号：没有它，柜台被清空也还有现成的最大号当地板，这一条就打不出来。
  const driver = `
import builtins, fcntl, importlib.util, os, sys

spec = importlib.util.spec_from_file_location('testrun', ${JSON.stringify(TEST_RUN)})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

directory = os.environ['SLOTS']
counter = os.path.join(directory, 'queue-counter')


def switch_to(name):
    global directory, counter
    directory = os.environ[name]
    counter = os.path.join(directory, 'queue-counter')


def counter_text():
    with open(counter, 'r', encoding='utf-8') as handle:
        return handle.read()


def take():
    return module.take_queue_entry(directory, fcntl)


def withdraw(entry):
    module.drop_queue_entry(entry[1], entry[2])


def seat():
    entry = take()
    withdrawn = entry[0]
    withdraw(entry)
    print('seated %d, counter %r' % (withdrawn, counter_text().strip()))
    return withdrawn


def check(where, withdrawn):
    complete = counter_text().strip() == str(withdrawn)
    first = take()
    withdraw(first)
    second = take()
    withdraw(second)
    ok = complete and first[0] > withdrawn and second[0] > first[0]
    print('%s: counter is still the old number: %s, next took %d, then %d, both bigger than %d: %s'
          % (where, complete, first[0], second[0], withdrawn, ok))
    return ok


def interrupted_while_the_counter_was_being_rewritten():
    # 打断点一：柜台（或者它的 .new）刚被 open(...,'w') 截断、内容还没写进去。
    # 产品「先写 .new 再换上去」时被截断的是 .new，柜台里还是完整的旧号；
    # 换成「原地清空再写」，清空的就是柜台本身，下一个取号的人读成 0，撤过的号又发一次。
    real_open = builtins.open
    fired = []

    def open_then_interrupt(file, mode='r', *args, **kwargs):
        handle = real_open(file, mode, *args, **kwargs)
        name = os.path.basename(file) if isinstance(file, str) else ''
        if 'w' in mode and name in ('queue-counter', 'queue-counter.new') and not fired:
            fired.append(name)
            handle.close()
            raise KeyboardInterrupt('interrupted while the counter was being rewritten')
        return handle

    builtins.open = open_then_interrupt
    try:
        take()
        print('no interrupt: the hook did not run (the take never rewrote the counter)')
        return False
    except KeyboardInterrupt:
        print('interrupted while rewriting %s' % fired[0])
        return True
    finally:
        builtins.open = real_open


def interrupted_before_the_counter_was_swapped_in():
    # 打断点二：新号已经落在 .new 里、还没换上去。
    real_replace = os.replace
    real_rename = os.rename
    fired = []

    def swap_then_interrupt(real):
        def swapping(src, dst, *args, **kwargs):
            if not fired:
                fired.append((src, dst))
                raise KeyboardInterrupt('interrupted before the counter was swapped in')
            return real(src, dst, *args, **kwargs)
        return swapping

    os.replace = swap_then_interrupt(real_replace)
    os.rename = swap_then_interrupt(real_rename)
    try:
        take()
        print('no interrupt: the counter was never swapped in one step '
              '(it was rewritten in place, so there is a window where it is empty)')
        return False
    except KeyboardInterrupt:
        return True
    finally:
        os.replace = real_replace
        os.rename = real_rename


ok = True
withdrawn = seat()
ok = interrupted_while_the_counter_was_being_rewritten() and check('rewritten in place', withdrawn) and ok
switch_to('SLOTS_B')
withdrawn = seat()
ok = interrupted_before_the_counter_was_swapped_in() and check('written but not swapped', withdrawn) and ok
if not ok:
    print('the counter lost the old number, or a withdrawn number was handed out again')
    sys.exit(1)
`;
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', driver], {
    cwd: scene.repos[0],
    env: { ...BASE_ENV, HOME: scene.tmp, SLOTS: slotsA, SLOTS_B: slotsB },
    encoding: 'utf8',
  });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /rewritten in place: counter is still the old number: True, next took \d+, then \d+, both bigger than \d+: True/);
  assert.match(out.stdout, /written but not swapped: counter is still the old number: True, next took \d+, then \d+, both bigger than \d+: True/);
});

test('排名额：前面还站着一个活人、他不来拿名额，新来的也不抢空名额', { timeout: 60_000 }, async (t) => {
  if (PYTHON_SKIP) return t.skip(PYTHON_SKIP);
  // 一个名额被占着、队首坐着一个真挂号（产品自己的 take_queue_entry 挂的，活着、不去拿名额）：
  // 空着的那一个该轮到队首，新来的⛔ 越过他自己先拿。老写法（排在前面还活着的不算，ahead 恒 0）
  // 下新来的看都不看前面，下一个轮询就抢走——这一条在老写法下每次都红，不靠谁先轮询的时机。
  const scene = makeScene(t, 2);
  const occupant = startRun(t, scene, 0);
  await waitFor(() => started(occupant), '占名额的那份没起来');
  const park = await parkedTicket(t, scene);
  const newcomer = gatedRun(t, scene, 1);
  await waitFor(() => startedPids(scene, 1).length === 1 || newcomer.output.includes(SLOT_QUEUE_LINE),
    '新来的既没报排队也没起：' + newcomer.output);
  assert.equal(startedPids(scene, 1).length, 0, '新来的越过排在前面的活人，抢走了空着的名额');

  // 「它没抢」再等 100 个轮询（轮询间隔 20ms）：老写法下最多一个轮询就抢到了，等满 2 秒还
  // 什么都没起，就是真没抢。等着的时候只有队首那个挂号在挡着，所以机器忙也不会等错。
  await new Promise(resolve => setTimeout(resolve, 2000));
  assert.equal(startedPids(scene, 1).length, 0, '新来的等了一会儿还是抢走了空着的名额');

  // 正面控制：队首走了，它就该接上——证明上面不是它压根拿不到名额
  park.release();
  await waitFor(() => startedPids(scene, 1).length === 1, '队首走了，新来的没接上：' + newcomer.output);

  releasePid(scene, 1, startedPids(scene, 1)[0]);
  release(occupant);
  const codes = (await Promise.all([occupant, newcomer].map(run => run.closed))).map(([code]) => code);
  assert.deepEqual(codes, [0, 0], '跑完的都是 0');
  await waitFor(() => queueEntriesLeft(scene).length === 0, '跑完以后还剩着挂号文件');
});
