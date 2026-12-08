const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { toolPython: PYTHON, spawnPath: PYTHON_PATH, flags: PYTHON_FLAGS } = require('./system-python');
const ROOT = path.resolve(__dirname, '..');
const TIMEOUT = path.join(ROOT, 'kit', 'tools', 'timeout.py');
const TEST_RUN = path.join(ROOT, 'kit', 'tools', 'test-run.py');
const MUTATE = path.join(ROOT, 'kit', 'tools', 'mutate.py');
const BASE_ENV = { PATH: PYTHON_PATH, LANG: 'en_US.UTF-8' };

function tmpdir(t, prefix = 'tool-test-run-', cleanup = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (cleanup) t.after(() => removeTree(dir));
  return dir;
}

// 这一格起的子进程可能在收尾那一刻还在目录里写东西，删早了是 ENOTEMPTY；
// 有上限地重试到真删掉，删不掉照样抛出来。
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

// 默认上限只防挂死，不当期限：负载下起 python、test-run 写日志头、被压低优先级的命令起来，单步就要好几秒
async function waitFor(check, message, turns = 1000) {
  for (let i = 0; i < turns; i += 1) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(message);
}

// 名额锁是整机共享的：测试都要给自己的名额目录，免得和别的 test-run 互相占锁
function envFor(dir, extra = {}) {
  const windows = process.platform === 'win32'
    ? { USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, TEMP: dir, TMP: dir, SystemRoot: process.env.SystemRoot }
    : {};
  return { ...BASE_ENV, HOME: dir, TMPDIR: dir, MOUSECREW_TEST_RUN_SLOT_DIR: path.join(dir, 'slots'), ...windows, ...extra };
}

function windowsTreeCheck(t, tool) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-windows-tree-'));
  const marker = path.join(dir, 'pids.json');
  const release = path.join(dir, 'release');
  const child = path.join(dir, 'child.js');
  const root = path.join(dir, 'root.js');
  const leaf = path.join(dir, 'leaf.js');
  let cleaned = false;
  t.after(() => {
    if (cleaned) fs.rmSync(dir, { recursive: true, force: true });
    else fs.writeFileSync(release, 'release');
  });
  fs.writeFileSync(leaf, 'const fs=require("node:fs");setInterval(()=>{if(fs.existsSync(process.argv[2]))process.exit(0)},100);setTimeout(()=>process.exit(0),60000);\n');
  fs.writeFileSync(child, [
    'const fs=require("node:fs"),{spawn}=require("node:child_process");',
    'const grand=spawn(process.execPath,[process.argv[3],process.argv[4]],{detached:true,stdio:"ignore"});grand.unref();',
    'fs.writeFileSync(process.argv[2],JSON.stringify({root:process.ppid,child:process.pid,grand:grand.pid}));',
    'setInterval(()=>{if(fs.existsSync(process.argv[4]))process.exit(0)},100);setTimeout(()=>process.exit(0),60000);',
  ].join('\n'));
  fs.writeFileSync(root, 'const fs=require("node:fs"),{spawn}=require("node:child_process");spawn(process.execPath,[process.argv[2],process.argv[3],process.argv[4],process.argv[5]],{stdio:"ignore"});setInterval(()=>{if(fs.existsSync(process.argv[5]))process.exit(0)},100);setTimeout(()=>process.exit(0),60000);\n');
  const target = path.join(dir, 'target.txt');
  fs.writeFileSync(target, 'alpha\n');
  const args = tool === TIMEOUT ? ['20'] : tool === TEST_RUN ? ['--secs', '20', '--']
    : [target, '--from', 'alpha', '--to', 'ALPHA', '--timeout', '20', '--'];
  const outLog = path.join(dir, 'out.log');
  const resultFile = path.join(dir, 'result.json');
  const code = [
    'import json,os,subprocess,sys,time',
    `sys.path.insert(0,${JSON.stringify(path.join(ROOT, 'kit', 'tools', 'lib'))})`,
    'import proctree',
    `cmd=[sys.executable,${JSON.stringify(tool)},*${JSON.stringify(args)},${JSON.stringify(process.execPath)},${JSON.stringify(root)},${JSON.stringify(child)},${JSON.stringify(marker)},${JSON.stringify(leaf)},${JSON.stringify(release)}]`,
    // 输出接文件不接 PIPE：等 pids.json 的 22 秒里没人读管道，test-run 的
    // 「命令原文」现在 4KB+，写满管道就把子进程卡在写上、命令永远起不来。
    `log=open(${JSON.stringify(outLog)},'wb')`,
    'p=subprocess.Popen(cmd,stdout=log,stderr=subprocess.STDOUT)',
    'try:',
    '  deadline=time.monotonic()+22',
    `  while not os.path.exists(${JSON.stringify(marker)}) and p.poll() is None and time.monotonic()<deadline: time.sleep(0.05)`,
    `  if not os.path.exists(${JSON.stringify(marker)}): raise RuntimeError('node 夹具没有报到')`,
    `  with open(${JSON.stringify(marker)},encoding='utf8') as f: ids=json.load(f)`,
    '  rows={r["pid"]:r for r in proctree.windows_processes() if r["pid"] in ids.values()}',
    '  if len(rows)!=3 or rows[ids["child"]]["parent"]!=ids["root"] or rows[ids["grand"]]["parent"]!=ids["child"]: raise RuntimeError("未读到预期三代进程")',
    '  identities={(r["pid"],r["ticks"]) for r in rows.values()}',
    '  rc=p.wait(timeout=60)',
    '  after={(r["pid"],r["ticks"]) for r in proctree.windows_processes()}',
    '  remaining=identities & after',
    '  grand_remaining=(ids["grand"],rows[ids["grand"]]["ticks"]) in remaining',
    `  open(${JSON.stringify(release)},'w').write('release')`,
    '  until=time.monotonic()+12',
    '  while identities & after and time.monotonic()<until:',
    '    time.sleep(0.2)',
    '    after={(r["pid"],r["ticks"]) for r in proctree.windows_processes()}',
    '  log.close()',
    `  json.dump({"code":rc,"observed":len(identities),"remaining":len(remaining),"grand_remaining":grand_remaining,"cleaned":not bool(identities & after)},open(${JSON.stringify(resultFile)},'w'))`,
    'finally:',
    '  try: log.close()',
    '  except Exception: pass',
    '  if p.poll() is None:',
    '    try: p.wait(timeout=60)',
    '    except subprocess.TimeoutExpired: p.kill();p.wait()',
  ].join('\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', code], {
    cwd: dir, env: envFor(dir), encoding: 'utf8', timeout: 85000,
  });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  result.output = fs.existsSync(outLog) ? fs.readFileSync(outLog, 'utf8') : '';
  cleaned = result.cleaned;
  assert.equal(result.cleaned, true, '测试自己的进程没有退出');
  assert.equal(result.code, tool === MUTATE ? 1 : 124, result.output);
  assert.equal(result.observed, 3);
  assert.equal(result.grand_remaining, false, `detached 孙子仍存活；${result.output}`);
  assert.equal(result.remaining, 0, result.output);
  if (tool === MUTATE) assert.equal(fs.readFileSync(target, 'utf8'), 'alpha\n');
}

function windowsBreakWhileRunning(t, tool) {
  const dir = tmpdir(t, 'tool-windows-break-');
  const ready = path.join(dir, 'ready');
  const outLog = path.join(dir, 'out.log');
  const resultFile = path.join(dir, 'result.json');
  const inner = `import os,time;open(${JSON.stringify(ready)},'w').write(str(os.getpid()));time.sleep(30)`;
  const args = tool === TIMEOUT ? ['25'] : ['--secs', '25', '--'];
  const code = [
    'import ctypes,json,os,signal,subprocess,sys,time',
    `sys.path.insert(0,${JSON.stringify(path.join(ROOT, 'kit', 'tools', 'lib'))})`,
    'import proctree',
    'si=subprocess.STARTUPINFO();si.dwFlags|=subprocess.STARTF_USESHOWWINDOW;si.wShowWindow=0',
    // 输出接文件不接 PIPE：等 ready 的 15 秒里没人读管道，命令原文现在 4KB+，
    // 写满管道就把子进程卡在写上、命令永远起不来。
    `log=open(${JSON.stringify(outLog)},'wb')`,
    `p=subprocess.Popen([sys.executable,${JSON.stringify(tool)},*${JSON.stringify(args)},sys.executable,'-c',${JSON.stringify(inner)}],stdout=log,stderr=subprocess.STDOUT,creationflags=subprocess.CREATE_NEW_CONSOLE|subprocess.CREATE_NEW_PROCESS_GROUP,startupinfo=si)`,
    'try:',
    '  deadline=time.monotonic()+15',
    `  while not os.path.exists(${JSON.stringify(ready)}) and p.poll() is None and time.monotonic()<deadline:time.sleep(0.05)`,
    `  if not os.path.exists(${JSON.stringify(ready)}):raise RuntimeError('命令没有报到')`,
    `  with open(${JSON.stringify(ready)}) as f: pid=int(f.read())`,
    '  rows=[r for r in proctree.windows_processes() if r["pid"]==pid]',
    '  if len(rows)!=1:raise RuntimeError("未读到命令身份")',
    '  identity=(pid,rows[0]["ticks"])',
    '  k=ctypes.WinDLL("kernel32",use_last_error=True);k.FreeConsole()',
    '  if not k.AttachConsole(p.pid):raise OSError(ctypes.get_last_error(),"AttachConsole")',
    '  if not k.SetConsoleCtrlHandler(None,True):raise OSError(ctypes.get_last_error(),"SetConsoleCtrlHandler")',
    '  if not k.GenerateConsoleCtrlEvent(1,p.pid):raise OSError(ctypes.get_last_error(),"GenerateConsoleCtrlEvent")',
    '  rc=p.wait(timeout=40)',
    '  log.close()',
    '  remaining=identity in {(r["pid"],r["ticks"]) for r in proctree.windows_processes()}',
    `  json.dump({"code":rc,"expected":128+signal.SIGBREAK,"remaining":remaining},open(${JSON.stringify(resultFile)},'w'))`,
    'finally:',
    '  try: log.close()',
    '  except Exception: pass',
    '  if p.poll() is None:',
    '    try:p.wait(timeout=40)',
    '    except subprocess.TimeoutExpired:p.kill();p.wait()',
  ].join('\n');
  const out = spawnSync(PYTHON, [...PYTHON_FLAGS, '-B', '-E', '-c', code], {
    cwd: dir, env: envFor(dir), encoding: 'utf8', timeout: 85000,
  });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  result.output = fs.existsSync(outLog) ? fs.readFileSync(outLog, 'utf8') : '';
  assert.equal(result.code, result.expected, result.output);
  assert.equal(result.remaining, false, result.output);
}

module.exports = { tmpdir, removeTree, waitFor, envFor, windowsTreeCheck, windowsBreakWhileRunning };
