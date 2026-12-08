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

test('test-run：Windows 命令先退仍读完持续写输出的孙子', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 30000 }, (t) => {
  const dir = tmpdir(t, 'tool-windows-output-', false);
  const identity = path.join(dir, 'identity.json');
  const ready = path.join(dir, 'ready');
  const lib = path.join(ROOT, 'kit', 'tools', 'lib');
  t.after(() => {
    if (fs.existsSync(identity)) {
      const cleanup = [
        'import json,sys',
        `sys.path.insert(0,${JSON.stringify(lib)})`,
        'import proctree',
        `with open(${JSON.stringify(identity)},encoding='utf8') as f: ident=json.load(f)`,
        'api=proctree.windows_api()',
        'handle=api.OpenProcess(0x100001 | 0x1000,False,ident["pid"])',
        'if handle:',
        '  try:',
        '    if proctree.windows_handle_birth(api,handle)==ident["birth"] and api.WaitForSingleObject(handle,0)==258:',
        '      if not api.TerminateProcess(handle,1) or api.WaitForSingleObject(handle,5000)!=0: raise RuntimeError("测试孙子没有退出")',
        '  finally: api.CloseHandle(handle)',
      ].join('\n');
      const result = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', cleanup], { cwd: dir, env: envFor(dir), encoding: 'utf8', timeout: 10000 });
      assert.equal(result.status, 0, result.stdout + result.stderr);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const grand = [
    'import ctypes,os,sys,time',
    `sys.path.insert(0,${JSON.stringify(lib)})`,
    'import proctree',
    'api=proctree.windows_api()',
    'parent=api.OpenProcess(0x100000,False,int(sys.argv[1]))',
    'if not parent: raise RuntimeError("无法打开父进程句柄")',
    `open(${JSON.stringify(ready)},'w').close()`,
    'try:',
    '  until=time.monotonic()+10',
    '  count=0',
    '  while api.WaitForSingleObject(parent,0)==258 and time.monotonic()<until and count<20000:',
    '    os.write(1,b"streaming-grandchild\\n");count+=1',
    '  if api.WaitForSingleObject(parent,0)!=0: raise RuntimeError("父进程未退出")',
    '  for _ in range(3000): os.write(1,b"streaming-grandchild\\n")',
    '  os.write(1,b"grandchild-final-line\\n")',
    'finally: api.CloseHandle(parent)',
  ].join('\n');
  const root = [
    'import json,os,subprocess,sys,time',
    `sys.path.insert(0,${JSON.stringify(lib)})`,
    'import proctree',
    `p=subprocess.Popen([sys.executable,'-c',${JSON.stringify(grand)},str(os.getpid())])`,
    'birth=proctree.windows_child_birth(p)',
    'if birth is None: p.kill();p.wait();raise RuntimeError("孙子出生身份不可读")',
    `with open(${JSON.stringify(identity)},'w',encoding='utf8') as f: json.dump({'pid':p.pid,'birth':birth},f)`,
    'until=time.monotonic()+10',
    `while not os.path.exists(${JSON.stringify(ready)}) and p.poll() is None and time.monotonic()<until: time.sleep(0.01)`,
    `if not os.path.exists(${JSON.stringify(ready)}): raise RuntimeError('孙子没报到')`,
    'sys.exit(7)',
  ].join('\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--secs', '15', '--', PYTHON, '-c', root], {
    cwd: dir, env: envFor(dir), encoding: 'utf8', timeout: 25000, maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(out.status, 7, out.stderr);
  assert.match(out.stdout, /^grandchild-final-line\r?$/m);
  const log = out.stdout.match(/日志：([^\r\n]+run\.log)/);
  assert.ok(log, 'test-run 没输出日志路径');
  assert.match(fs.readFileSync(log[1], 'utf8'), /^grandchild-final-line\r?$/m);
});

test('test-run：Windows 根正常退出后持续输出不超过限时加两秒', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 15000 }, async (t) => {
  const dir = tmpdir(t, 'tool-windows-output-limit-');
  const ready = path.join(dir, 'ready');
  const release = path.join(dir, 'release');
  const done = path.join(dir, 'done');
  const leaf = `import os,time;open(${JSON.stringify(ready)},'w').write('ready');end=time.monotonic()+10\ntry:\n while not os.path.exists(${JSON.stringify(release)}) and time.monotonic()<end:\n  print('leaf',flush=True);time.sleep(.01)\nexcept OSError: pass\nfinally: open(${JSON.stringify(done)},'w').close()`;
  const root = `import os,subprocess,sys,time;subprocess.Popen([sys.executable,'-c',${JSON.stringify(leaf)}])\nwhile not os.path.exists(${JSON.stringify(ready)}):time.sleep(.01)\nsys.exit(7)`;
  const start = Date.now();
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--secs', '2', '--', PYTHON, '-c', root], {
    cwd: dir, env: envFor(dir), encoding: 'utf8', timeout: 12000,
  });
  fs.writeFileSync(release, 'release');
  const elapsed = Date.now() - start;
  await waitFor(() => fs.existsSync(done), 'test descendant did not exit', 500);
  assert.equal(out.status, 7, out.stdout + out.stderr);
  assert.ok(elapsed < 8000, out.stdout + out.stderr);
  assert.match(out.stderr, /输出管道仍未关闭/);
  assert.match(out.stdout, /leaf/);
});

test('test-run：Windows 根退出后静默子孙持管道不阻塞', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 20000 }, async (t) => {
  const dir = tmpdir(t, 'tool-windows-output-silent-');
  const ready = path.join(dir, 'ready');
  const release = path.join(dir, 'release');
  const done = path.join(dir, 'done');
  const leaf = `import os,time;open(${JSON.stringify(ready)},'w').close();end=time.monotonic()+20\nwhile not os.path.exists(${JSON.stringify(release)}) and time.monotonic()<end:time.sleep(.05)\nopen(${JSON.stringify(done)},'w').close()`;
  const root = `import os,subprocess,sys,time;subprocess.Popen([sys.executable,'-c',${JSON.stringify(leaf)}])\nwhile not os.path.exists(${JSON.stringify(ready)}):time.sleep(.01)\nsys.exit(7)`;
  const start = Date.now();
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', TEST_RUN, '--secs', '15', '--', PYTHON, '-c', root], {
    cwd: dir, env: envFor(dir), encoding: 'utf8', timeout: 10000,
  });
  fs.writeFileSync(release, 'release');
  const elapsed = Date.now() - start;
  await waitFor(() => fs.existsSync(done), 'test descendant did not exit', 500);
  assert.equal(out.status, 7, out.stdout + out.stderr);
  assert.ok(elapsed < 8000, out.stdout + out.stderr);
  assert.doesNotMatch(out.stderr, /输出管道仍未关闭/);
});

test('test-run：Windows 限时收根、子和 detached 孙', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 90000 }, (t) => {
  windowsTreeCheck(t, TEST_RUN);
});
