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

test('test-run：Windows 假家和 real-home 逐项从真实启动器读回', { skip: process.platform !== 'win32' || PYTHON_SKIP || SHELL_SKIP, timeout: 90_000 }, (t) => {
  const dir = tmpdir(t);
  const values = {};
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']) {
    values[name] = path.join(dir, name);
    fs.mkdirSync(values[name]);
  }
  const env = { ...values, PATH: PYTHON_PATH, SystemRoot: process.env.SystemRoot,
    MOUSECREW_TEST_RUN_SLOT_DIR: path.join(dir, 'slots') };
  const script = 'const os=require("node:os"); console.log(JSON.stringify({HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE,APPDATA:process.env.APPDATA,LOCALAPPDATA:process.env.LOCALAPPDATA,TEMP:process.env.TEMP,TMP:process.env.TMP,PYTHON_MANAGER_AUTOMATIC_INSTALL:process.env.PYTHON_MANAGER_AUTOMATIC_INSTALL,homedir:os.homedir(),tmpdir:os.tmpdir()}))';
  const invoke = (args) => spawnSyncInShell(TOOL, ['test-run', ...args, '--', process.execPath, '-e', script], {
    cwd: dir, env, encoding: 'utf8', timeout: 85000,
  });
  const readValues = (result) => {
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout.split(/\r?\n/).find(line => line.startsWith('{"HOME"')));
  };
  const fake = readValues(invoke([]));
  for (const name of Object.keys(values)) {
    assert.notEqual(fake[name], values[name], `${name} used the caller value`);
    assert.match(fake[name], /mousecrew-test-run-/i, `${name} was not in the test scene`);
  }
  assert.equal(fake.PYTHON_MANAGER_AUTOMATIC_INSTALL, '0');
  assert.equal(fake.homedir, fake.USERPROFILE);
  assert.equal(fake.tmpdir, fake.TEMP);
  const pythonHome = spawnSyncInShell(TOOL, ['test-run', '--', PYTHON, '-c', 'import os; print("PYHOME=" + os.path.expanduser("~"))'], {
    cwd: dir, env, encoding: 'utf8', timeout: 85000,
  });
  assert.equal(pythonHome.status, 0, pythonHome.stdout + pythonHome.stderr);
  assert.match(pythonHome.stdout, /PYHOME=.*mousecrew-test-run-/i);
  const real = readValues(invoke(['--real-home', '--env', 'python_manager_automatic_install=1']));
  for (const name of Object.keys(values)) assert.equal(real[name], values[name], `${name} did not return to caller value`);
  assert.equal(real.PYTHON_MANAGER_AUTOMATIC_INSTALL, '0');
  assert.equal(real.homedir, values.USERPROFILE);
  assert.equal(real.tmpdir, values.TEMP);
});

test('Windows 收树：同号但出生时间不对的无关进程不收', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 90000 }, (t) => {
  const dir = tmpdir(t, 'tool-windows-identity-');
  const code = [
    'import json,subprocess,sys,time',
    `sys.path.insert(0,${JSON.stringify(path.join(ROOT, 'kit', 'tools', 'lib'))})`,
    'import proctree',
    'root=subprocess.Popen([sys.executable,"-c","import time;time.sleep(60)","tree-owner-784"])',
    'other=subprocess.Popen([sys.executable,"-c","import time;time.sleep(60)","unrelated-784"])',
    'try:',
    '  root_birth=proctree.windows_child_birth(root)',
    '  other_birth=proctree.windows_child_birth(other)',
    '  if not root_birth or not other_birth:raise RuntimeError("出生身份没读到")',
    '  rows=proctree.windows_processes()',
    '  before=next((r for r in rows if r["pid"]==other.pid and r["ticks"]==other_birth and "unrelated-784" in (r.get("command") or "")),None)',
    '  if before is None:raise RuntimeError("未确认无关进程的身份和命令")',
    '  original=proctree.windows_extend_tree',
    '  def inject(owned,rows):',
    '    result=original(owned,rows)',
    '    result[other.pid]={"pid":other.pid,"parent":root.pid,"ticks":str(int(other_birth)+10)}',
    '    return result',
    '  proctree.windows_extend_tree=inject',
    '  proctree.stop_tree(root.pid,child=root,birth_ticks=root_birth)',
    '  after=proctree.windows_processes()',
    '  alive=other.poll() is None and any(r["pid"]==other.pid and r["ticks"]==other_birth and "unrelated-784" in (r.get("command") or "") for r in after)',
    '  print(json.dumps({"root_ended":root.poll() is not None,"other_alive":alive}))',
    'finally:',
    '  if root.poll() is None:root.kill();root.wait()',
    '  if other.poll() is None:other.kill();other.wait()',
  ].join('\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', code], {
    cwd: dir, env: envFor(dir), encoding: 'utf8', timeout: 80000,
  });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.deepEqual(JSON.parse(out.stdout.trim()), { root_ended: true, other_alive: true });
});
