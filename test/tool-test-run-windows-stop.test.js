const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { toolPython: PYTHON, spawnPath: PYTHON_PATH, flags: PYTHON_FLAGS, toolSkip: PYTHON_SKIP } = require('./system-python');
const { spawnSyncInShell, skip: SHELL_SKIP } = require('./agent-shell');
const { tmpdir, removeTree, waitFor, envFor, windowsTreeCheck, windowsBreakWhileRunning } = require('./tool-test-run-windows-helpers');
const ROOT = path.resolve(__dirname, '..');
const TIMEOUT = path.join(ROOT, 'kit', 'tools', 'timeout.py');
const TEST_RUN = path.join(ROOT, 'kit', 'tools', 'test-run.py');
const MUTATE = path.join(ROOT, 'kit', 'tools', 'mutate.py');
const TOOL = path.join(ROOT, 'bin', 'mousecrew-tool');

test('test-run：Windows 运行时只强收包装器也释放名额和同命令锁', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 90000 }, async (t) => {
  const dir = tmpdir(t, 'tool-windows-killed-run-', false);
  const env = envFor(dir);
  const children = [];
  const closed = [];
  const releases = ['a', 'b'].map(name => path.join(dir, `release-${name}`));
  const readies = ['a', 'b'].map(name => path.join(dir, `ready-${name}`));
  const command = [
    'import os,time',
    'open(os.environ["READY"],"w").write("ready")',
    'deadline=time.monotonic()+40',
    'while not os.path.exists(os.environ["RELEASE"]) and time.monotonic()<deadline:time.sleep(0.05)',
  ].join('\n');
  const start = index => {
    const args = [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--env', `READY=${readies[index]}`,
      '--env', `RELEASE=${releases[index]}`, '--', PYTHON, '-c', command];
    const child = spawn(PYTHON, args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    children.push(child);
    closed.push(once(child, 'close'));
    return { child, output: () => output };
  };
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    for (const file of releases) fs.writeFileSync(file, 'release');
    await Promise.allSettled(closed);
    await removeTree(dir);
  });
  const first = start(0);
  await waitFor(() => fs.existsSync(readies[0]), 'first command did not start', 1000);
  const second = start(1);
  await waitFor(() => second.output().includes('排队（'), 'second command did not queue', 1000);
  first.child.kill('SIGKILL');
  await waitFor(() => fs.existsSync(readies[1]), 'queued command did not acquire released locks', 1000);
  fs.writeFileSync(releases[0], 'release');
  fs.writeFileSync(releases[1], 'release');
  const [code] = await closed[1];
  assert.equal(code, 0, second.output());
});

test('test-run：Windows 读不到进程表仍强收可确认的根并明确报警', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 30000 }, (t) => {
  const dir = tmpdir(t);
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
    `sys.argv=[${JSON.stringify(TEST_RUN)},'--secs','2','--',sys.executable,'-c','import time;time.sleep(30)']`,
    `try: runpy.run_path(${JSON.stringify(TEST_RUN)},run_name='__main__')`,
    'except SystemExit as e: code=e.code',
    'print("RESULT=%s ROOT_ENDED=%s" % (code,bool(children and children[0].poll() is not None)))',
  ].join('\n');
  const result = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', code], {
    cwd: dir, env: envFor(dir), encoding: 'utf8', timeout: 25000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /RESULT=124 ROOT_ENDED=True/);
  assert.match(result.stderr, /读不到进程表，没法确认收干净了/);
});

test('test-run：Windows 读表失败后子孙持续输出仍及时退124', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 20000 }, async (t) => {
  const dir = tmpdir(t);
  const ready = path.join(dir, 'ready');
  const release = path.join(dir, 'release');
  const done = path.join(dir, 'done');
  const leaf = `import os,time;open(${JSON.stringify(ready)},'w').write('ready');end=time.monotonic()+12\ntry:\n while not os.path.exists(${JSON.stringify(release)}) and time.monotonic()<end:\n  print('leaf',flush=True);time.sleep(.01)\nexcept OSError: pass\nfinally: open(${JSON.stringify(done)},'w').close()`;
  const root = `import os,subprocess,sys,time;subprocess.Popen([sys.executable,'-c',${JSON.stringify(leaf)}])\nwhile not os.path.exists(${JSON.stringify(ready)}):time.sleep(.01)\ntime.sleep(20)`;
  const code = [
    'import runpy,sys',
    `sys.path.insert(0,${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})`,
    'import lib.proctree',
    'def fail(): raise OSError("process table unavailable")',
    'lib.proctree.windows_processes=fail',
    `sys.argv=[${JSON.stringify(TEST_RUN)},'--secs','2','--',sys.executable,'-c',${JSON.stringify(root)}]`,
    `runpy.run_path(${JSON.stringify(TEST_RUN)},run_name='__main__')`,
  ].join('\n');
  const start = Date.now();
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', code], {
    cwd: dir, env: envFor(dir), encoding: 'utf8', timeout: 15000,
  });
  fs.writeFileSync(release, 'release');
  const elapsed = Date.now() - start;
  await waitFor(() => fs.existsSync(done), 'test descendant did not exit', 500);
  assert.equal(out.status, 124, out.stdout + out.stderr);
  assert.ok(elapsed < 8000, out.stdout + out.stderr);
  assert.match(out.stderr, /读不到进程表，没法确认收干净了/);
  assert.match(out.stderr, /输出管道仍未关闭/);
});

test('timeout：Windows 读不到进程表仍强收可确认的根并明确报警', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 30000 }, (t) => {
  const dir = tmpdir(t);
  const code = [
    'import runpy,subprocess,sys',
    `sys.path.insert(0,${JSON.stringify(path.join(ROOT, 'kit', 'tools'))})`,
    'import lib.proctree',
    'def fail(): raise OSError("process table unavailable")',
    'lib.proctree.windows_processes=fail',
    'real_popen=subprocess.Popen',
    'children=[]',
    'def record(*a,**kw):',
    '  p=real_popen(*a,**kw);children.append(p);return p',
    'subprocess.Popen=record',
    `sys.argv=[${JSON.stringify(TIMEOUT)},'2',sys.executable,'-c','import time;time.sleep(30)']`,
    `try: runpy.run_path(${JSON.stringify(TIMEOUT)},run_name='__main__')`,
    'except SystemExit as e: code=e.code',
    'print("RESULT=%s ROOT_ENDED=%s" % (code,bool(children and children[0].poll() is not None)))',
  ].join('\n');
  const result = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', code], {
    cwd: dir, env: envFor(dir), encoding: 'utf8', timeout: 25000,
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /RESULT=124 ROOT_ENDED=True/);
  assert.match(result.stderr, /读不到进程表，没法确认收干净了/);
});
