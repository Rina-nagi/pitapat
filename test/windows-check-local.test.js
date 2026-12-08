const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const scripts = path.resolve(__dirname, '../scripts/windows-check');
const repoRoot = path.resolve(__dirname, '..');
const native = path.join(scripts, 'local-native.py');
const options = { skip: process.platform === 'win32' ? 'C017门回归在Mac跑；Windows另验真实ACL和任务' : false };

// 协调器（scripts/windows-check/local-windows.py 的 run）自己要求 Python 3.13+，真车道上装的就是 3.13；
// 这台机器的 python3 不够时（Linux 发行版一般还是 3.12）那六条走 cleanup / lock 的测试跑不起来，照原意跳。
const coordinatorPython = (() => {
  if (process.platform === 'win32') return 'unknown';
  const result = spawnSync('python3', ['-c', 'import sys;print(f"{sys.version_info.major}.{sys.version_info.minor}")'], { encoding: 'utf8' });
  const text = (result.stdout || '').trim();
  return result.status === 0 && /^\d+\.\d+$/.test(text) ? text : 'unknown';
})();
const [coordinatorMajor, coordinatorMinor] = coordinatorPython.split('.').map(Number);
const coordinatorRuns = coordinatorMajor > 3 || (coordinatorMajor === 3 && coordinatorMinor >= 13);
const runOptions = options.skip || coordinatorRuns ? options
  : { skip: `coordinator needs Python 3.13 or newer; this python3 is ${coordinatorPython}` };

// 写保护的链接那条要先自己把链接 chmod 成只读，Linux 上 os.chmod 不支持 follow_symlinks=False
// （Python 直接抛 NotImplementedError），所以造不出这个场景；能造再跑。
const chmodsSymlinks = (() => {
  if (process.platform === 'win32') return false;
  const script = 'import os,pathlib,shutil,tempfile\n'
    + 'd = pathlib.Path(tempfile.mkdtemp(prefix="mousecrew-chmod-"))\n'
    + 'try:\n'
    + '    os.symlink(d / "t", d / "l")\n'
    + '    os.chmod(d / "l", 0o644, follow_symlinks=False)\n'
    + '    print("ok")\n'
    + 'except NotImplementedError:\n'
    + '    print("no")\n'
    + 'finally:\n'
    + '    shutil.rmtree(d, ignore_errors=True)'; // eslint-disable-line
  const result = spawnSync('python3', ['-c', script], { encoding: 'utf8', timeout: 15000 });
  return (result.stdout || '').trim() === 'ok';
})();
const chmodOptions = chmodsSymlinks ? runOptions
  : { skip: 'this platform cannot chmod a symlink without following it, so a write-protected link cannot be made' };

function python(code, args = [], env = process.env) {
  const source = `import importlib.util,json,sys\ns=importlib.util.spec_from_file_location('native',sys.argv[1])\nn=importlib.util.module_from_spec(s)\nexec(compile(s.loader.get_source(s.name),sys.argv[1],'exec'),n.__dict__)\n${code}`;
  return spawnSync('python3', ['-B', '-I', '-c', source, native, ...args], { env, encoding: 'utf8', timeout: 15000 });
}

function rejected(code, reason) {
  const result = python(code);
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, reason);
}

test('Windows work-root gate refuses an existing directory before granting permissions', options, () => {
  rejected("n.check_work_root(r'D:\\mousecrew-test\\existing',r'D:\\mousecrew-test',True,[])", /already exists/);
});

test('Windows work-root gate refuses paths outside the test directory', options, () => {
  for (const target of ['D:\\mousecrew-test\\..\\outside', 'D:\\', 'C:\\Users\\someone']) {
    rejected(`n.check_work_root(${JSON.stringify(target)},r'D:\\mousecrew-test',False,[])`, /below the test directory/);
  }
});

test('Windows work-root gate refuses a symlink or junction at any intervening level', options, () => {
  rejected("n.check_work_root(r'D:\\mousecrew-test\\link\\new',r'D:\\mousecrew-test',False,[r'D:\\mousecrew-test\\link'])", /reparse point/);
});

test('Windows task cleanup selects only this run complete name, never its prefix', options, () => {
  const own = 'mousecrew-windows-' + '1'.repeat(32) + '-renderer';
  const other = 'mousecrew-windows-' + '2'.repeat(32) + '-renderer';
  const result = python('names=json.loads(sys.argv[2]);print(json.dumps(n.task_deletions(names,sys.argv[3])))', [JSON.stringify([own, other, own + '-other']), own]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [own]);
  const cleanup = python(`
class Scheduler:
 def __init__(self):self.removed=[]
 def register_task(self,*args):return {'name':args[0]}
 def remove_task(self,name):self.removed.append(name)
name=sys.argv[2]
for failure in [RuntimeError,KeyboardInterrupt]:
 scheduler=Scheduler()
 try:
  with n.WindowsNative.task(scheduler,name,'current-user',2,'python','worker','D:\\\\mousecrew-test',120):raise failure()
 except failure:pass
 assert scheduler.removed==[name]
print('failure and interruption both removed the exact task')`, [own]);
  assert.equal(cleanup.status, 0, cleanup.stderr);
  assert.match(cleanup.stdout, /failure and interruption both removed the exact task/);
});

test('Windows privilege readback names the four states', options, () => {
  const result = python('print(json.dumps([n.privilege_state(False,None),n.privilege_state(True,None),n.privilege_state(True,0x1),n.privilege_state(True,0x2)]))');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['令牌里本来没有', '拿掉了', '关着', '开着']);
});

test('Windows PowerShell failures name the exit code and whatever the shell printed', options, () => {
  const result = python(`import types
shell=types.SimpleNamespace(powershell='powershell.exe')
outcome=[]
for code,stdout,stderr in [(3221225794,b'',b''),(1,b'ignored',b'Get-CimInstance : Access denied\\r\\n'),(1,b'partial\\r\\n',b''),(-9,b'',b'')]:
    n.subprocess.run=lambda *a,**k:types.SimpleNamespace(returncode=code,stdout=stdout,stderr=stderr)
    try:n.WindowsNative.powershell_json(shell,'x')
    except RuntimeError as error:outcome.append(str(error))
print(json.dumps(outcome))`);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [
    'PowerShell exited 0xC0000142: no output',
    'PowerShell exited 0x00000001: Get-CimInstance : Access denied',
    'PowerShell exited 0x00000001: partial',
    'PowerShell exited 0xFFFFFFF7: no output',
  ]);
});

test('Windows job measure keeps going when every listed process exits before its command line is read', options, () => {
  const result = python(`import base64,types
def shell(command,**kwargs):
    script=base64.b64decode(command[-1]).decode('utf-16le')
    # 照 Windows PowerShell 5.1：一条没匹配上时，管道接 ConvertTo-Json 什么都不打；先拢成数组的写法打 []。
    return types.SimpleNamespace(returncode=0,stdout=b'[]' if "if($rows.Count -eq 0){'[]'}" in script else b'',stderr=b'')
n.subprocess.run=shell
fake=types.SimpleNamespace(powershell='powershell.exe',job_processes=lambda handle:[4100,4200],
    process=lambda pid:{'pid':pid,'created100ns':'1','createdAt':'t','active':False})
fake.powershell_json=lambda script,environment=None:n.WindowsNative.powershell_json(fake,script,environment)
print(json.dumps(n.WindowsNative.job_measure(fake,'job')))`);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [
    { pid: 4100, created100ns: '1', createdAt: 't', active: false, cmd: null },
    { pid: 4200, created100ns: '1', createdAt: 't', active: false, cmd: null },
  ]);
});

test('Windows phase run names the worker exit code and its log when the worker exits without a result', options, t => {
  const base = scratch(t, 'windows-phase-silent-');
  const result = windowsRun(`from pathlib import Path
root=Path(sys.argv[2])/'runs'/'silent'
control=root/'windows-check-results'/'control'
control.mkdir(parents=True)
class Native:
    def job_pids(self,name,terminate=False):return []
    def job_open(self,name,access=4):return None
    def job_measure(self,handle):return []
    def job_terminate(self,handle):pass
    def job_close(self,handle):pass
guard=type('Guard',(),{'poll':lambda self:None})()
try:r.phase_run(Native(),{'runId':'silent'},root,{'phase':'build','seconds':5},guard)
except RuntimeError as error:print(json.dumps({'message':str(error),'log':(control/'build-controller.log').read_text()}))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  const outcome = JSON.parse(result.stdout);
  assert.equal(outcome.message, 'build worker exited 0x00000002 without writing build-worker.json; its output is in build-controller.log');
  assert.match(outcome.log, /can't open file/);
});

test('Windows phase workers drop backup privileges before the phase command and stop when one stays enabled', options, t => {
  const base = scratch(t, 'windows-privileges-');
  const result = windowsRun(`import json
from pathlib import Path
base=Path(sys.argv[2])
run_id='3'*32
directory=base/'lane'
root=directory/'runs'/run_id
root.mkdir(parents=True)
control=root/'windows-check-results'/'control'
class Native:
    readback=None
    def __init__(self):self.calls=[]
    def profile_snapshot(self):return {'directories':[],'registry':[],'disks':[]}
    def drop_backup_privileges(self):
        self.calls.append('drop')
        return self.readback
    def run_command(self,name,command,cwd,environment,seconds,logs,stop_file=None):
        self.calls.append('run')
        return {'exitCode':0,'timedOut':False,'seconds':1,'remainingChildren':0}
class Module:
    TEST_DIRECTORY=str(base)
    WindowsNative=Native
def readback(own,child,failure=None):
    return {'own':own,'child':child,'childPid':4242,'notAssigned':False,'failure':failure}
cases={
 'removed':readback({'SeBackupPrivilege':'拿掉了','SeRestorePrivilege':'拿掉了'},{'SeBackupPrivilege':'拿掉了','SeRestorePrivilege':'拿掉了'}),
 'absent':readback({'SeBackupPrivilege':'令牌里本来没有','SeRestorePrivilege':'令牌里本来没有'},{'SeBackupPrivilege':'令牌里本来没有','SeRestorePrivilege':'令牌里本来没有'}),
 'enabled':readback({'SeBackupPrivilege':'开着','SeRestorePrivilege':'拿掉了'},{'SeBackupPrivilege':'开着','SeRestorePrivilege':'拿掉了'},'still enabled after removal: SeBackupPrivilege')}
r.load_native=lambda:Module
r.validate_request=lambda request,directory:(root,directory)
request={'runId':run_id,'root':str(root),'directory':str(directory),'node':'/usr/bin/true','lane':'backend','files':[],'mirror':None,'waitSeconds':0}
phase={'phase':'bootstrap','seconds':5}
outcome={}
for name,value in cases.items():
    native=Native()
    native.readback=value
    Module.WindowsNative=lambda native=native:native
    code=r.worker({'request':request,'phase':phase})
    outcome[name]={'code':code,'calls':native.calls,'saved':json.loads((control/'bootstrap-privileges.json').read_text()),
                   'error':json.loads((control/'bootstrap-worker.json').read_text()).get('error')}
print(json.dumps(outcome))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  const outcome = JSON.parse(result.stdout);
  assert.deepEqual(outcome.removed.calls, ['drop', 'run']);
  assert.equal(outcome.removed.code, 0);
  assert.equal(outcome.removed.saved.failure, null);
  assert.equal(outcome.removed.saved.child.SeRestorePrivilege, '拿掉了');
  assert.deepEqual(outcome.absent.calls, ['drop', 'run']);
  assert.equal(outcome.absent.code, 0);
  assert.deepEqual(outcome.enabled.calls, ['drop']);
  assert.equal(outcome.enabled.code, 1);
  assert.match(outcome.enabled.error, /SeBackupPrivilege/);
  assert.match(outcome.enabled.saved.failure, /still enabled/);
});

test('Windows task registration uses an interactive token without password or elevation', options, () => {
  const result = python("print(json.dumps(n.task_policy('mousecrew-windows-'+'1'*32+'-renderer',r'DOMAIN\\user')))");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { name: 'mousecrew-windows-' + '1'.repeat(32) + '-renderer', user: 'DOMAIN\\user', logonType: 3, runLevel: 0, password: null });
});

test('Windows registered task XML uses the interactive token and least privilege without a password', options, () => {
  const result = python(`
from datetime import datetime,timezone
import xml.etree.ElementTree as ET
policy=n.task_policy('mousecrew-windows-'+'1'*32+'-renderer','current-user')
root=ET.fromstring(n.task_definition(policy,'python','worker',r'D:\\mousecrew-test',120,datetime(2026,11,10,tzinfo=timezone.utc)))
ns={'t':'http://schemas.microsoft.com/windows/2004/02/mit/task'}
principal=root.find('t:Principals/t:Principal',ns)
print(json.dumps({'runLevel':principal.find('t:RunLevel',ns).text,'logonType':principal.find('t:LogonType',ns).text,'passwords':len(root.findall('.//t:Password',ns))}))`);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { runLevel: 'LeastPrivilege', logonType: 'InteractiveToken', passwords: 0 });
});

test('Windows task definition limits execution and expires itself after the phase deadline', options, () => {
  const result = python(`
from datetime import datetime,timedelta,timezone
import xml.etree.ElementTree as ET
start=datetime(2026,11,10,20,0,tzinfo=timezone.utc)
policy=n.task_policy('mousecrew-windows-'+'1'*32+'-renderer','current-user')
definition=n.task_definition(policy,'python','worker',r'D:\\mousecrew-test',120,start)
root=ET.fromstring(definition)
ns={'t':'http://schemas.microsoft.com/windows/2004/02/mit/task'}
end=root.find('t:Triggers/t:TimeTrigger/t:EndBoundary',ns).text
execution=root.find('t:Settings/t:ExecutionTimeLimit',ns).text
deletion=root.find('t:Settings/t:DeleteExpiredTaskAfter',ns).text
assert execution=='PT120S'
assert deletion=='PT0S'
assert start+timedelta(seconds=120)<=datetime.fromisoformat(end)<=start+timedelta(seconds=120+n.TASK_EXPIRY_MARGIN_SECONDS)
assert root.find('t:Settings/t:StartWhenAvailable',ns).text=='false'
print(json.dumps({'endBoundary':end,'executionTimeLimit':execution,'deleteExpiredTaskAfter':deletion}))`);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { endBoundary: '2026-11-10T20:03:00+00:00', executionTimeLimit: 'PT120S', deleteExpiredTaskAfter: 'PT0S' });
});

test('Mac run keeps key contents out of bundle transport, every SSH input, output and fetched results', options, t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-run-key-gate-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const key = path.join(directory, 'marked identity'), marker = 'PRIVATE-KEY-CONTENT-MUST-NOT-ESCAPE-' + path.basename(directory);
  fs.writeFileSync(key, marker);
  const repo = path.join(directory, 'repo'), bin = path.join(directory, 'bin'), output = path.join(directory, 'results'), calls = path.join(directory, 'ssh-calls.jsonl');
  fs.mkdirSync(path.join(repo, 'scripts/windows-check'), { recursive: true }); fs.mkdirSync(bin);
  for (const name of ['local-native.py', 'local-windows.py']) fs.copyFileSync(path.join(scripts, name), path.join(repo, 'scripts/windows-check', name));
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture runner']]) {
    const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
  }
  const head = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(head.status, 0, head.stderr);
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/usr/bin/env python3
import base64,io,json,os,sys,zipfile
data=sys.stdin.buffer.read()
with open(os.environ['FAKE_SSH_CALL'],'a') as f:f.write(json.dumps({'args':sys.argv[1:],'stdin':data.decode('utf-8')})+'\\n')
if data:
 print('fake Windows phase complete')
else:
 buffer=io.BytesIO()
 with zipfile.ZipFile(buffer,'w') as z:z.writestr('summary/run-summary.json','{"phases":[]}')
 print(base64.b64encode(buffer.getvalue()).decode(),end='')
`, { mode: 0o755 });
  const result = spawnSync('python3', ['-B', '-I', path.join(scripts, 'local-mac.py'), 'run', '--host', 'example.invalid', '--user', 'test', '--key', key,
    '--repo', repo, '--commit', 'HEAD', '--node', 'x', '--directory', 'D:\\mousecrew-test\\runner', '--output', output], {
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, FAKE_SSH_CALL: calls }, encoding: 'utf8', timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr);
  const rows = fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, 2, 'run must upload a bundle and fetch the results');
  for (const row of rows) assert.equal(row.args[row.args.indexOf('-i') + 1], key, 'each SSH connection must receive only this key path');
  for (const row of rows) assert.deepEqual(row.args.filter((arg, index) => row.args[index - 1] === '-o' && arg.startsWith('ServerAlive')), ['ServerAliveInterval=30', 'ServerAliveCountMax=10'], 'each SSH connection must notice a dead peer');
  const uploaded = JSON.parse(rows[0].stdin);
  assert.equal(uploaded.commit, head.stdout.trim()); assert.ok(Buffer.from(uploaded.bundle, 'base64').length > 0);
  assert.equal(uploaded.waitSeconds, 0, 'run without --wait-seconds still sends 0 (reject while the lock is held), not the stop default');
  assert.equal(uploaded.mirror, null, 'run without --mirror sends no Electron mirror: the shared Electron cache on that machine is keyed by download URL, and the copy already there came from GitHub');
  assert.deepEqual(Object.keys(uploaded.sources).sort(), ['local-native.py', 'local-windows.py']);
  assert.equal(rows[1].stdin, '');
  const returned = fs.readdirSync(output, { recursive: true }).map(name => path.join(output, name)).filter(name => fs.statSync(name).isFile()).map(name => fs.readFileSync(name, 'utf8')).join('\n');
  const transported = Buffer.from(uploaded.bundle, 'base64').toString('utf8');
  assert.equal((result.stdout + result.stderr + returned + rows.map(row => row.stdin).join('\n') + transported).includes(marker), false, 'key contents escaped through the real run entry');
  assert.equal((result.stdout + result.stderr + returned).includes(key), false, 'key path escaped into output');
});

test('Mac entry passes only a key path to ssh and never reads or returns its contents', options, t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-key-gate-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const key = path.join(directory, 'marked identity');
  const marker = 'PRIVATE-KEY-CONTENT-MUST-NOT-ESCAPE-' + path.basename(directory);
  fs.writeFileSync(key, marker);
  const bin = path.join(directory, 'bin');
  const output = path.join(directory, 'results');
  const calls = path.join(directory, 'ssh-call.json');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/usr/bin/env python3
import base64,io,json,os,sys,zipfile
args=sys.argv[1:]
matched='-i' in args and args[args.index('-i')+1]==os.environ['FAKE_IDENTITY_PATH']
with open(os.environ['FAKE_SSH_CALL'],'w') as f:json.dump({'matched':matched},f)
buffer=io.BytesIO()
with zipfile.ZipFile(buffer,'w') as z:z.writestr('summary/run-summary.json','{"phases":[]}')
print(base64.b64encode(buffer.getvalue()).decode(),end='')
`, { mode: 0o755 });
  const result = spawnSync('python3', ['-I', path.join(scripts, 'local-mac.py'), 'fetch', '--host', 'example.invalid', '--user', 'test', '--key', key,
    '--directory', 'D:\\mousecrew-test\\runner', '--run-id', '1'.repeat(32), '--output', output], {
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, FAKE_IDENTITY_PATH: key, FAKE_SSH_CALL: calls },
    encoding: 'utf8', timeout: 15000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(calls, 'utf8')), { matched: true });
  const returned = fs.readdirSync(output, { recursive: true }).map(name => path.join(output, name))
    .filter(name => fs.statSync(name).isFile()).map(name => fs.readFileSync(name, 'utf8')).join('\n');
  assert.equal((result.stdout + result.stderr + returned).includes(marker), false, 'key contents escaped through the real Mac entry');
  assert.equal((result.stdout + result.stderr + returned).includes(key), false, 'key path escaped into output');
});

test('Mac stop without --wait-seconds asks Windows to wait at most 300 seconds, inside the 10-minute watchdog of a silent foreground command', options, t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-stop-wait-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  const calls = path.join(directory, 'ssh-calls.jsonl');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/usr/bin/env python3
import base64,io,json,os,sys,zipfile
data=sys.stdin.buffer.read()
with open(os.environ['FAKE_SSH_CALLS'],'a') as f:f.write(json.dumps({'command':sys.argv[-1],'stdin':data.decode('utf-8')})+'\\n')
if data:
 print('fake Windows exec complete')
else:
 buffer=io.BytesIO()
 with zipfile.ZipFile(buffer,'w') as z:z.writestr('summary/run-summary.json','{"phases":[]}')
 print(base64.b64encode(buffer.getvalue()).decode(),end='')
`, { mode: 0o755 });
  let round = 0;
  const sshCalls = (action, extra) => {
    fs.rmSync(calls, { force: true });
    const result = spawnSync('python3', ['-I', path.join(scripts, 'local-mac.py'), action, '--host', 'example.invalid', '--user', 'test',
      '--key', path.join(directory, 'key'), '--directory', 'D:\\mousecrew-test\\runner', '--output', path.join(directory, 'results-' + (round += 1)), ...extra], {
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, FAKE_SSH_CALLS: calls },
      encoding: 'utf8', timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr);
    return fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  };
  const remoteTimeout = extra => {
    const [call] = sshCalls('stop', ['--run-id', '1'.repeat(32), ...extra]);
    const script = Buffer.from(call.command.match(/b64decode\('([A-Za-z0-9+/=]+)'\)/)[1], 'base64').toString('utf8');
    return JSON.parse(Buffer.from(script.match(/b64decode\('([A-Za-z0-9+/=]+)'\)/)[1], 'base64').toString('utf8')).timeout;
  };
  assert.equal(remoteTimeout([]), 300);
  assert.equal(remoteTimeout(['--wait-seconds', '45']), 45);
  assert.equal(remoteTimeout(['--wait-seconds', '0']), 0, 'an explicit 0 is sent as 0, only an omitted --wait-seconds becomes 300');
  // exec 省略时照旧发 0（锁占着就拒），stop 的 300 不漏过去；run 那头在「Mac run keeps key contents…」那格钉。
  const script = path.join(directory, 'probe.py');
  fs.writeFileSync(script, 'print(1)\n');
  const [execCall] = sshCalls('exec', ['--node', 'x', '--script', script, '--limit-seconds', '60']);
  assert.equal(JSON.parse(execCall.stdin).waitSeconds, 0);
});

test('Mac fetch takes the results of a run whose coordinator died holding its lock, but not while any of its processes live', options, t => {
  const directory = scratch(t, 'windows-fetch-stale-');
  const key = path.join(directory, 'identity');
  fs.writeFileSync(key, 'not a key');
  const bin = path.join(directory, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/usr/bin/env python3
import base64,os,pathlib,re,sys
script=base64.b64decode(re.search(r"b64decode\\('([A-Za-z0-9+/=]+)'\\)",sys.argv[-1])[1]).decode()
os.chdir(os.environ['FAKE_SCENE'])
pathlib.Path.lstat=lambda self:type('Attributes',(),{'st_file_attributes':0})()
exec(compile(script,'fetch','exec'),{'__name__':'__main__'})
`, { mode: 0o755 });
  // 那台的路径在这台 Mac 上整串是一个文件名：在现场目录里照字面建出来，远端脚本原样能找到。
  const scene = path.join(directory, 'scene');
  const lockDirectory = path.join(scene, 'D:\\mousecrew-test\\runner');
  const root = path.join(scene, 'D:\\mousecrew-test\\runner\\runs\\stale1');
  const owner = { pid: 11008, created100ns: '134404119329296117', runId: 'stale1' };
  fs.mkdirSync(lockDirectory, { recursive: true });
  fs.mkdirSync(path.join(root, 'windows-check-results', 'control'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lock-owner.json'), JSON.stringify(owner));
  fs.writeFileSync(path.join(lockDirectory, 'run.lock'), JSON.stringify(owner));
  fs.writeFileSync(path.join(root, 'windows-check-results', 'control', 'plan.json'), JSON.stringify({ phases: [{ phase: 'root-tests' }, { phase: 'build' }] }));
  fs.writeFileSync(path.join(root, 'windows-check-results', 'control', 'error.json'), '{"type":"FileNotFoundError"}');
  fs.writeFileSync(path.join(root, 'local-native.py'), `import json,os
class WindowsNative:
    def __init__(self):self.state=json.load(open(os.environ['FAKE_STATE']))
    def job_pids(self,name):return [7] if any(name.endswith('-'+phase) for phase in self.state['busy']) else []
    def process(self,pid):return self.state['owner']
`);
  const state = path.join(directory, 'state.json');
  const fetch = (name, busy, alive) => {
    fs.writeFileSync(state, JSON.stringify({ busy, owner: alive ? { ...owner, active: true } : null }));
    const output = path.join(directory, name);
    const result = spawnSync('python3', ['-I', path.join(scripts, 'local-mac.py'), 'fetch', '--host', 'example.invalid', '--user', 'test', '--key', key,
      '--directory', 'D:\\mousecrew-test\\runner', '--run-id', 'stale1', '--output', output], {
      env: { PATH: bin + path.delimiter + process.env.PATH, FAKE_SCENE: scene, FAKE_STATE: state }, encoding: 'utf8', timeout: 15000,
    });
    const files = fs.existsSync(output) ? fs.readdirSync(output, { recursive: true }).sort() : [];
    return { result, files, output };
  };
  for (const [name, busy, alive] of [['alive', [], true], ['busy', ['build'], false]]) {
    const { result, files } = fetch(name, busy, alive);
    assert.notEqual(result.status, 0, name);
    assert.match(result.stderr, /Run still owns processes; fetch after cleanup/, name);
    assert.deepEqual(files, [], name);
  }
  const { result, files, output } = fetch('stale', [], false);
  assert.match(result.stderr, /Run stale1 ended before producing a lane summary; partial results saved/, result.stderr);
  assert.deepEqual(files, ['control', path.join('control', 'error.json'), path.join('control', 'plan.json'), path.join('control', 'post-ssh-cleanup.json')]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(output, 'control', 'post-ssh-cleanup.json'), 'utf8')), {
    jobProcessCounts: { bootstrap: 0, 'root-tests': 0, build: 0 }, mainExited: true, ownLockReleased: false,
  });
  fs.writeFileSync(path.join(lockDirectory, 'run.lock'), JSON.stringify({ ...owner, runId: 'next1' }));
  const released = fetch('released', [], false);
  assert.match(released.result.stderr, /partial results saved/, released.result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(released.output, 'control', 'post-ssh-cleanup.json'), 'utf8')).ownLockReleased, true);
});

const coordinator = path.join(scripts, 'local-windows.py');

function windowsRun(code, args, home) {
  const source = `import importlib.util,json,os,sys\ns=importlib.util.spec_from_file_location('coordinator',sys.argv[1])\nr=importlib.util.module_from_spec(s)\ns.loader.exec_module(r)\n${code}`;
  return spawnSync('python3', ['-B', '-I', '-c', source, coordinator, ...args], { env: { PATH: process.env.PATH, HOME: home }, encoding: 'utf8', timeout: 15000 });
}

function scratch(t, prefix) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('Windows run environment drops every PATH directory holding a Claude launcher', options, t => {
  const root = scratch(t, 'windows-claude-path-');
  const entry = (name, file, folder = false) => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory);
    if (file && folder) fs.mkdirSync(path.join(directory, file));
    else if (file) fs.writeFileSync(path.join(directory, file), '');
    return directory;
  };
  const host = [
    entry('exe', 'claude.exe'), entry('lookalike', 'claude.txt'), entry('cmd', 'claude.cmd'), entry('bare', 'claude'),
    entry('empty'), entry('bat', 'claude.bat'), path.join(root, 'missing'), entry('com', 'claude.com'),
    entry('folder', 'claude', true), entry('ps1', 'claude.ps1'),
  ];
  const node = path.join(root, 'portable-node', 'node.exe');
  const result = windowsRun(`from pathlib import Path
os.environ['PATH']=sys.argv[2]
env=r.environment({'root':sys.argv[3],'node':sys.argv[4],'lane':'backend','files':[],'mirror':None},sys.argv[3])
print(json.dumps({'path':env['PATH'],'removed':env['WINDOWS_CHECK_CLAUDE_DIRS_REMOVED'],'interpreter':str(Path(sys.executable).parent)}))`, [host.join(path.delimiter), root, node], root);
  assert.equal(result.status, 0, result.stderr);
  const printed = JSON.parse(result.stdout);
  const kept = ['lookalike', 'empty', 'missing', 'folder'].map(name => path.join(root, name));
  const entries = printed.path.split(path.delimiter);
  assert.deepEqual(entries.slice(0, 2), [path.join(root, 'fake-bin'), path.dirname(node)], 'fake claude launcher first, then the portable Node directory');
  const interpreterInPath = entries[2] === printed.interpreter;
  assert.deepEqual(interpreterInPath ? entries.slice(3) : entries.slice(2), kept, 'host PATH keeps only directories without a Claude launcher');
  assert.equal(printed.removed, interpreterInPath ? '6' : '7');
});

test('Windows run keeps the coordinator interpreter out of PATH when its own directory holds a Claude launcher', options, t => {
  const root = scratch(t, 'windows-python-claude-');
  const shady = path.join(root, 'shady-python');
  fs.mkdirSync(shady);
  fs.writeFileSync(path.join(shady, 'python.exe'), '');
  fs.writeFileSync(path.join(shady, 'claude.cmd'), '');
  const clean = path.join(root, 'clean');
  fs.mkdirSync(clean);
  const node = path.join(root, 'portable-node', 'node.exe');
  const result = windowsRun(`import sys as interpreter
os.environ['PATH']=sys.argv[2]
interpreter.executable=sys.argv[5]
env=r.environment({'root':sys.argv[3],'node':sys.argv[4],'lane':'backend','files':[],'mirror':None},sys.argv[3])
print(json.dumps({'path':env['PATH'],'removed':env['WINDOWS_CHECK_CLAUDE_DIRS_REMOVED'],'interpreter':r.interpreter_directory()}))`,
  [[clean].join(path.delimiter), root, node, path.join(shady, 'python.exe')], root);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    path: [path.join(root, 'fake-bin'), path.dirname(node), clean].join(path.delimiter),
    removed: '1',
    interpreter: null,
  });
});

test('Windows run environment keeps npm and Electron downloads in one shared directory outside every run', options, t => {
  const root = scratch(t, 'windows-download-cache-');
  const result = windowsRun(`env=r.environment({'root':sys.argv[2],'node':sys.argv[3],'lane':'backend','files':[],'mirror':None},sys.argv[2])
print(json.dumps({name:env[name] for name in ['electron_config_cache','npm_config_cache']}))`, [root, path.join(root, 'node.exe')], root);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    electron_config_cache: 'D:\\mousecrew-test\\download-cache\\electron',
    npm_config_cache: 'D:\\mousecrew-test\\download-cache\\npm',
  });
});

test('Windows run IDs stay short, lowercase and unique, and the run root survives secret redaction', options, () => {
  const mac = path.join(scripts, 'local-mac.py');
  const result = spawnSync('python3', ['-B', '-I', '-c', `import importlib.util,sys,json
s=importlib.util.spec_from_file_location('mac',sys.argv[1])
m=importlib.util.module_from_spec(s)
exec(compile(s.loader.get_source(s.name),sys.argv[1],'exec'),m.__dict__)
print(json.dumps([m.new_run_id() for _ in range(40)]))`, mac], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  const ids = JSON.parse(result.stdout);
  assert.equal(new Set(ids).size, 40, 'every run gets its own ID');
  const { redactSecrets } = require('../src/lib/start-failure.js');
  for (const id of ids) {
    assert.match(id, /^[a-z0-9]{1,16}$/);
    const root = `D:\\mousecrew-test\\sample-a-whole-round\\runs\\${id}\\repo\\test\\x.test.js`;
    assert.equal(redactSecrets(root), root, 'the run root must not look like a secret');
  }
});

test('Windows run recognises the short run IDs in requests, locks and the control Job owner, and still refuses anything else', runOptions, t => {
  const base = scratch(t, 'windows-run-id-');
  const lane = 'D:\\mousecrew-test\\lane', laneRuns = lane + '\\runs\\', testDirectory = 'D:\\mousecrew-test';
  const result = windowsRun(`import contextlib,io,os,time
from pathlib import Path
base=Path(sys.argv[2])
outcome={}
short='ab12cd34';legacy='ef56gh78'
root=base/'lane'/'runs'/short
root.mkdir(parents=True)
def binding(run_id,root,directory):
    return {'runId':run_id,'root':root,'directory':directory,'node':'python','lane':'backend','files':[],'mirror':None,'waitSeconds':0}
outcome['accepted']=[str(part) for part in r.validate_request(binding(short,${JSON.stringify(laneRuns)}+short,${JSON.stringify(lane)}),${JSON.stringify(testDirectory)})]
try:
    r.validate_request(binding('a'*20,${JSON.stringify(laneRuns)}+'a'*20,${JSON.stringify(lane)}),${JSON.stringify(testDirectory)})
    outcome['long']='accepted'
except ValueError as failure:outcome['long']=str(failure)
class Native:
    def __init__(self,alive):self.alive=alive
    def process(self,pid):
        if pid==os.getpid():return {'pid':pid,'active':True,'created100ns':'1','createdAt':'x'}
        if self.alive and pid==999999:return {'pid':pid,'active':True,'created100ns':'5','createdAt':'x'}
        return None
    def job_pids(self,name):return []
    def root_facts(self,path,test_directory):return True,[]
class Module:
    TEST_DIRECTORY=str(base)
    def utc_now():return 'now'
def lane_run(name,lock_id,alive,blocker=False):
    lane=base/name;target=lane/'runs'/short;target.mkdir(parents=True)
    stale=lane/'runs'/legacy;stale.mkdir(parents=True)
    if blocker:(stale/'busy.txt').write_text('x')
    r.save(lane/'run.lock',{'pid':999999,'created100ns':'5','runId':lock_id,'user':'u','startedAt':'then'})
    printed=io.StringIO()
    try:
        with contextlib.redirect_stdout(printed):lock,own=r.acquire(Native(alive),Module,{'runId':short},target,lane,0)
        return {'stale':stale.exists(),'owner':r.read(lock)['runId'],'printed':printed.getvalue().strip()}
    except Exception as failure:return {'error':type(failure).__name__,'stale':stale.exists(),'printed':printed.getvalue().strip()}
outcome['staleShort']=lane_run('stale-short',legacy,False)
outcome['busyShort']=lane_run('busy-short',legacy,True)
outcome['dotted']=lane_run('dotted','ab.12',True)
outcome['dotted']['lock']=r.read(base/'dotted'/'run.lock')['runId']
class ControlNative:
    def __init__(self,command):self.command=command;self.creates=0
    def create_job(self,name):self.creates+=1;return self.creates>1
    def job_pids(self,name):return [41]
    def process(self,pid):return {'pid':pid,'active':True,'created100ns':'1','createdAt':'x'}
    def powershell_json(self,script):return self.command
class RefusingNative(ControlNative):
    def create_job(self,name):raise OSError(5,'Access is denied')
def claim(command,native=ControlNative):
    printed=io.StringIO()
    try:
        with contextlib.redirect_stdout(printed):r.claim_control(native(command),time.monotonic(),base/'control-queue')
        return {'result':'claimed'}
    except RuntimeError as failure:return {'error':str(failure),'printed':printed.getvalue().strip()}
outcome['claimed']=claim(r'py -3 -c "x \\runs\\ab12cd34\\request.json"')
outcome['unidentified']=claim('py -3 -c x')
outcome['refused']=claim('py -3 -c x',RefusingNative)
outcome['queueLeft']=sorted(entry.name for entry in (base/'control-queue').iterdir())
print(json.dumps(outcome))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    accepted: [laneRuns + 'ab12cd34', lane],
    long: 'Run root is not bound to this exact run ID',
    staleShort: { stale: false, owner: 'ab12cd34', printed: '' },
    busyShort: { error: 'RuntimeError', stale: true, printed: 'Busy: u started then; run ef56gh78' },
    dotted: { error: 'RuntimeError', stale: true, printed: '', lock: 'ab.12' },
    claimed: { error: 'Single-run Job is occupied; this run did not start', printed: 'Busy: current-user started x; run ab12cd34' },
    unidentified: { error: 'Machine-wide control Job owner does not identify a Windows run', printed: '' },
    refused: { error: 'Could not create the machine-wide control Job', printed: '' },
    queueLeft: [],
  });
});

test('Windows task names accept the short run IDs and refuse anything else', options, () => {
  const accepted = python("print(json.dumps(n.task_policy('mousecrew-windows-ab12cd34-renderer',r'DOMAIN\\user')['name']))");
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout), 'mousecrew-windows-ab12cd34-renderer');
  rejected("n.task_policy('mousecrew-windows-ab.12-renderer','current-user')", /Invalid complete task name/);
  rejected("n.task_policy('mousecrew-windows-ABCDEF12-renderer','current-user')", /Invalid complete task name/);
});

test('Windows control claim retries when the queued owner exits while its command line is read', options, t => {
  const result = windowsRun(`import time
from pathlib import Path
class Native:
    def __init__(self,gone,failure):self.gone=gone;self.failure=failure;self.creates=0;self.reads=0
    def create_job(self,name):
        self.creates+=1
        return self.creates>1
    def job_pids(self,name):return [41]
    def process(self,pid):
        if pid==os.getpid():return {'pid':pid,'active':True,'created100ns':'1','createdAt':'x'}
        self.reads+=1
        if self.gone and self.reads>1:return None
        return {'pid':pid,'active':True,'created100ns':'1000','createdAt':'2026-01-01T00:00:00+00:00'}
    def powershell_json(self,script):raise self.failure()
queue=Path(sys.argv[2])/'control-queue'
outcome={}
for kind,failure in [('notJson',lambda:json.JSONDecodeError('Expecting value','',0)),
                     ('powershell',lambda:RuntimeError('PowerShell exited 0xC0000142: no output'))]:
    outcome[kind]={'gone':r.claim_control(Native(True,failure),time.monotonic()+5,queue)}
    try:r.claim_control(Native(False,failure),time.monotonic()+5,queue)
    except RuntimeError as error:outcome[kind]['alive']=str(error)
print(json.dumps(outcome))`, [scratch(t, 'windows-claim-queue-')], scratch(t, 'windows-claim-'));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    notJson: { gone: 'Global\\mousecrew-windows-control', alive: 'Machine-wide control Job owner does not identify a Windows run' },
    powershell: { gone: 'Global\\mousecrew-windows-control', alive: 'PowerShell exited 0xC0000142: no output' },
  });
});

test('Windows control claim waits while the control Job is empty during an owner handoff', options, t => {
  const result = windowsRun(`from pathlib import Path
class Clock:
    def __init__(self):self.now=0.0;self.slept=[]
    def monotonic(self):return self.now
    def sleep(self,seconds):self.slept.append(seconds);self.now+=seconds
class Native:
    def __init__(self,empty):self.empty=empty;self.creates=0
    def create_job(self,name):
        self.creates+=1
        return self.creates>self.empty
    def job_pids(self,name):return [41] if self.creates%2 else []
    def process(self,pid):return {'pid':pid,'active':False,'created100ns':'1','createdAt':'x'}
def claim(empty,deadline):
    r.time=Clock()
    native=Native(empty)
    try:outcome=r.claim_control(native,deadline,Path(sys.argv[2])/'control-queue')
    except RuntimeError as error:outcome=str(error)
    return {'outcome':outcome,'creates':native.creates,'slept':r.time.slept}
print(json.dumps({'handoff':claim(2,5),'stuck':claim(99,2.5)}))`, [scratch(t, 'windows-claim-empty-queue-')], scratch(t, 'windows-claim-empty-'));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    handoff: { outcome: 'Global\\mousecrew-windows-control', creates: 3, slept: [1, 1] },
    stuck: { outcome: 'Machine-wide control Job is occupied; its owner is still claiming it', creates: 4, slept: [1, 1, 1] },
  });
});

test('Windows control claim queues behind earlier live waiters, drops dead or reborn tickets, and always removes its own', options, t => {
  const result = windowsRun(`import contextlib,io
from pathlib import Path
class Clock:
    def __init__(self):self.now=0.0;self.slept=[]
    def monotonic(self):return self.now
    def sleep(self,seconds):self.slept.append(seconds);self.now+=seconds
class Native:
    def __init__(self,earlier_until,reborn):self.earlier_until=earlier_until;self.reborn=reborn;self.creates=[]
    def process(self,pid):
        if pid==os.getpid():return {'pid':pid,'active':True,'created100ns':'500','createdAt':'x'}
        if pid==6 and r.time.now<1:return {'pid':6,'active':True,'created100ns':'150','createdAt':'x'}
        if pid==7 and r.time.now<self.earlier_until:return {'pid':7,'active':True,'created100ns':'100','createdAt':'x'}
        if pid==8:return {'pid':8,'active':True,'created100ns':'201' if self.reborn else '200','createdAt':'x'}
        if pid==9:return {'pid':9,'active':True,'created100ns':'900','createdAt':'x'}
        return None
    def create_job(self,name):self.creates.append(r.time.now);return True
def claim(name,earlier,earlier_until,reborn,deadline):
    queue=Path(sys.argv[2])/name
    queue.mkdir()
    for ticket in [*earlier,'00000000000000000900-9','notes.txt']:(queue/ticket).touch()
    r.time=Clock()
    native=Native(earlier_until,reborn)
    printed=io.StringIO()
    try:
        with contextlib.redirect_stdout(printed):outcome=r.claim_control(native,deadline,queue)
    except RuntimeError as error:outcome=str(error)
    return {'outcome':outcome,'creates':native.creates,'slept':r.time.slept,'printed':printed.getvalue().splitlines(),'left':sorted(entry.name for entry in queue.iterdir())}
print(json.dumps({
    'waits':claim('waits',['00000000000000000100-7'],3,False,10),
    'two':claim('two',['00000000000000000100-7','00000000000000000150-6'],3,False,10),
    'reborn':claim('reborn',['00000000000000000200-8'],0,True,10),
    'deadline':claim('deadline',['00000000000000000100-7'],99,False,2.5),
}))`, [scratch(t, 'windows-claim-queue-order-')], scratch(t, 'windows-claim-order-'));
  assert.equal(result.status, 0, result.stderr);
  const later = ['00000000000000000900-9', 'notes.txt'];
  assert.deepEqual(JSON.parse(result.stdout), {
    waits: { outcome: 'Global\\mousecrew-windows-control', creates: [3], slept: [1, 1, 1], printed: ['Queued: 1 ahead of this run'], left: later },
    two: { outcome: 'Global\\mousecrew-windows-control', creates: [3], slept: [1, 1, 1], printed: ['Queued: 2 ahead of this run', 'Queued: 1 ahead of this run'], left: later },
    reborn: { outcome: 'Global\\mousecrew-windows-control', creates: [0], slept: [], printed: [], left: later },
    deadline: { outcome: 'Single-run Job is occupied; this run did not start', creates: [], slept: [1, 1, 1], printed: ['Queued: 1 ahead of this run'], left: ['00000000000000000100-7', ...later] },
  });
});

test('Windows run cleanup reports git status as unknown when no repository was cloned', runOptions, t => {
  const root = scratch(t, 'windows-cleanup-');
  const result = windowsRun(`import subprocess
from pathlib import Path
root=Path(sys.argv[2])
class Native:
    def wait_job_empty(self,name,terminate=False):pass
    def remove_task(self,name):pass
    def root_facts(self,path,directory):return True,[]
class Module:
    TEST_DIRECTORY=str(root)
    WindowsNative=Native
def refuse(native,deadline,queue):raise RuntimeError('control refused')
r.load_native=lambda:Module
r.validate_request=lambda request,directory:(root,root)
r.claim_control=refuse
request={'runId':'1'*32,'root':str(root),'node':'/usr/bin/true','lane':'backend','files':[],'mirror':None,'waitSeconds':0}
outcome=[]
for cloned in [False,True]:
    (root/'root-acl.json').write_text('{}')
    if cloned:subprocess.run(['git','init','--quiet',str(root/'repo')],check=True)
    try:r.run(request)
    except RuntimeError:pass
    outcome.append(json.loads((root/'windows-check-results/control/cleanup.json').read_text())['gitStatusClean'])
print(json.dumps(outcome))`, [root], root);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [null, true]);
});

const runHarness = `import contextlib,io,shutil,stat,subprocess
from pathlib import Path
base=Path(sys.argv[2])
run_id='2'*32
class Native:
    def wait_job_empty(self,name,terminate=False):pass
    def remove_task(self,name):pass
    def stop_children(self,name):pass
    def profile_snapshot(self):return {'directories':[],'registry':[],'disks':[]}
    def root_facts(self,path,directory):
        target=Path(path)
        reparses=[str(item) for item in [target,*target.parents][:len(target.relative_to(directory).parts)+1] if item.is_symlink()]
        return target.exists(),reparses
class Module:
    TEST_DIRECTORY=str(base)
    WindowsNative=Native
    def utc_now():return 'now'
r.load_native=lambda:Module
state={}
r.validate_request=lambda request,test_directory:(state['root'],state['directory'])
r.claim_control=lambda native,deadline,queue:'control'
real_guard=r.start_msys_guard
r.start_msys_guard=lambda root,env:type('Guard',(),{'poll':lambda self:None})()
real_acquire=r.acquire
def acquire(native,module,request,root,directory,deadline):
    lock=directory/'run.lock';identity={'runId':request['runId']}
    r.save(root/'lock-owner.json',identity);os.link(root/'lock-owner.json',lock)
    return lock,identity
r.acquire=acquire
def clone(request,root,control):
    repo=root/'repo'
    (repo/'.github/workflows').mkdir(parents=True)
    (repo/'.github/workflows/windows-check.yml').write_text("node-version: '22.19.0'")
    (repo/'desktop').mkdir()
    for name in ['package-lock.json','desktop/package-lock.json']:(repo/name).write_text('{}')
    subprocess.run(['git','init','--quiet',str(repo)],check=True)
    return repo
r.clone=clone
node=base/'node'
node.write_text("""#!/bin/sh
if [ "$1" = "--version" ]; then echo v22.19.0; exit 0; fi
if [ "$2" = "--plan" ] && [ -f "$(dirname "$0")/bad-plan" ]; then echo 'Error: WINDOWS_CHECK_TEST_FILES names files outside test or desktop/renderer/test: renderer/test/a.test.mjs' >&2; exit 1; fi
if [ "$2" = "--plan" ]; then echo '{"phases":[]}'; exit 0; fi
if [ -f "$(dirname "$0")/red-summary" ]; then exit 3; fi
exit 0
""")
node.chmod(0o755)
def fresh(name):
    directory=base/name;root=directory/'runs'/run_id
    root.mkdir(parents=True)
    for file in ['root-acl.json','local-native.py','local-windows.py','request.json','candidate.bundle']:(root/file).write_text('{}')
    home=root/'mousecrew-root-tests-x'/'tmp';home.mkdir(parents=True);(home/'scratch.txt').write_text('x')
    state.update(root=root,directory=directory)
    return {'runId':run_id,'commit':'4'*40,'root':str(root),'directory':str(directory),'node':str(node),'lane':'backend','files':[],'mirror':None,'waitSeconds':0}
def attempt(request):
    try:
        with contextlib.redirect_stdout(io.StringIO()):code,error=r.run(request),None
    except Exception as failure:code,error=None,type(failure).__name__;state['message']=str(failure)
    root=state['root']
    return {'code':code,'error':error,'left':sorted(p.name for p in root.iterdir()),'locked':(state['directory']/'run.lock').exists(),
            'cleanup':(root/'windows-check-results/control/cleanup.json').exists()}
`;

const kept = ['local-native.py', 'lock-owner.json', 'windows-check-results'];

test('Windows lane verifies the live Git Bash tmp before any phase and reports the actual directory', runOptions, t => {
  const base = scratch(t, 'windows-msys-tmp-');
  const result = windowsRun(`${runHarness}
bash=base/'programs'/'Git'/'bin'/'bash.exe';bash.parent.mkdir(parents=True);bash.write_text('')
os.environ['ProgramFiles']=str(base/'programs')
real_popen=subprocess.Popen
actual=[None]
class Process:
    def __init__(self,command,**options):
        assert command[0]==str(bash)
        assert options['env']['TEMP']==str(state['root']/'msys-tmp')
        assert options['env']['TMP']==str(state['root']/'msys-tmp')
        options['stdout'].write((str(actual[0])+'\\n').encode())
        options['stdout'].flush()
    def poll(self):return None
def guard(root,env):
    subprocess.Popen=Process
    try:return real_guard(root,env)
    finally:subprocess.Popen=real_popen
r.start_msys_guard=guard
cloned=[]
def counted_clone(request,root,control):
    cloned.append(str(root))
    return clone(request,root,control)
r.clone=counted_clone
outcome={}
for name in ['existing','missing']:
    request=fresh(name)
    actual[0]=base/'different' if name=='existing' else base/'missing-tmp'
    if name=='existing':actual[0].mkdir()
    outcome[name]=attempt(request)
    summary=json.loads((state['root']/'windows-check-results/summary/run-summary.json').read_text())
    outcome[name]['guard']=summary[-1]
    outcome[name]['cloned']=str(state['root']) in cloned
print(json.dumps(outcome))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  const outcome = JSON.parse(result.stdout);
  for (const name of ['existing', 'missing']) {
    assert.equal(outcome[name].guard.actual, path.join(base, name === 'existing' ? 'different' : 'missing-tmp'));
    assert.equal(outcome[name].guard.matches, false);
    assert.equal(outcome[name].guard.exists, name === 'existing');
    assert.equal(outcome[name].guard.ok, name === 'existing');
  }
  assert.equal(outcome.existing.code, 0);
  assert.equal(outcome.existing.cloned, true);
  assert.equal(outcome.missing.error, 'RuntimeError');
  assert.equal(outcome.missing.cloned, false);
  assert.equal(outcome.missing.locked, false);
});

test('Windows run leaves only the fetch files and releases its lock whether it passes, is refused or fails midway', runOptions, t => {
  const base = scratch(t, 'windows-prune-');
  const result = windowsRun(`${runHarness}
outcome={'passed':attempt(fresh('passed'))}
def refuse(native,deadline,queue):outcome['claimQueue']=str(queue);raise RuntimeError('Single-run Job is occupied; this run did not start')
r.claim_control=refuse
outcome['refused']=attempt(fresh('refused'))
r.claim_control=lambda native,deadline,queue:'control'
def full(request,root,control):raise OSError(28,'No space left on device')
r.clone=full
outcome['midway']=attempt(fresh('midway'))
r.clone=clone
(base/'red-summary').write_text('')
outcome['red']=attempt(fresh('red'))
(base/'red-summary').unlink()
def occupied(native,module,request,root,directory,deadline):raise RuntimeError('Single-run lock is occupied; this run did not start')
r.acquire=occupied
request=fresh('occupied')
r.save(state['directory']/'run.lock',{'runId':'5'*32})
outcome['occupied']=attempt(request)
r.acquire=acquire
def stolen(request,root,control):
    r.save(state['directory']/'run.lock',{'runId':'6'*32})
    return clone(request,root,control)
r.clone=stolen
outcome['stolen']=attempt(fresh('stolen'))
outcome['stolen']['message']=state['message']
r.clone=clone
copyfile=shutil.copyfile
def acl_full(source,target,**options):raise OSError(28,'No space left on device')
shutil.copyfile=acl_full
outcome['aclFull']=attempt(fresh('acl-full'))
shutil.copyfile=copyfile
print(json.dumps(outcome))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    passed: { code: 0, error: null, left: kept, locked: false, cleanup: true },
    refused: { code: null, error: 'RuntimeError', left: ['local-native.py', 'windows-check-results'], locked: false, cleanup: true },
    midway: { code: null, error: 'OSError', left: kept, locked: false, cleanup: true },
    red: { code: 3, error: null, left: kept, locked: false, cleanup: true },
    occupied: { code: null, error: 'RuntimeError', left: ['local-native.py', 'windows-check-results'], locked: true, cleanup: true },
    stolen: { code: null, error: 'RuntimeError', left: kept, locked: true, cleanup: true, message: 'Lock identity changed; refusing to remove it' },
    aclFull: { code: null, error: 'OSError', left: ['local-native.py', 'windows-check-results'], locked: false, cleanup: true },
    claimQueue: path.join(base, 'control-queue'),
  });
});

test('Windows run writes the plan refusal text and exit code into error.json', runOptions, t => {
  const base = scratch(t, 'windows-plan-refused-');
  const result = windowsRun(`${runHarness}
(base/'bad-plan').write_text('')
outcome=attempt(fresh('plan-refused'))
outcome['saved']=json.loads((state['root']/'windows-check-results/control/error.json').read_text())
print(json.dumps(outcome))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  const { saved: { where, ...saved }, ...outcome } = JSON.parse(result.stdout);
  assert.deepEqual({ ...outcome, saved }, {
    code: null, error: 'RuntimeError', left: kept, locked: false, cleanup: true,
    saved: { type: 'RuntimeError', message: 'run.cjs --plan exited 1: Error: WINDOWS_CHECK_TEST_FILES names files outside test or desktop/renderer/test: renderer/test/a.test.mjs' },
  });
  assert.match(where.at(-1), /^local-windows\.py:\d+ run$/);
});

test('Windows run still prunes its root and releases its lock when the disk fills while writing profile.json', runOptions, t => {
  const base = scratch(t, 'windows-prune-full-');
  const result = windowsRun(`${runHarness}
save=r.save
blocked=['profile.json']
def full(path,value):
    if path.name in blocked:raise OSError(28,'No space left on device')
    save(path,value)
r.save=full
outcome={'profile':attempt(fresh('full'))}
blocked=['cleanup.json']
outcome['cleanup']=attempt(fresh('cleanup-full'))
print(json.dumps(outcome))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    profile: { code: null, error: 'OSError', left: kept, locked: false, cleanup: true },
    cleanup: { code: null, error: 'OSError', left: kept, locked: false, cleanup: false },
  });
});

test('Windows run takes its closing profile after the run root is pruned and before the lock is released', runOptions, t => {
  const base = scratch(t, 'windows-profile-after-prune-');
  const result = windowsRun(`${runHarness}
seen=[]
def snapshot(self):
    seen.append({'left':sorted(p.name for p in state['root'].iterdir()),'locked':(state['directory']/'run.lock').exists()})
    return {'directories':[],'registry':[],'disks':[{'drive':'D','freeBytes':len(seen)}]}
Native.profile_snapshot=snapshot
outcome=attempt(fresh('measured'))
outcome['seen']=seen
outcome['disks']=json.loads((state['root']/'windows-check-results/control/profile.json').read_text())
print(json.dumps(outcome))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  const { seen, disks, ...outcome } = JSON.parse(result.stdout);
  assert.deepEqual(outcome, { code: 0, error: null, left: kept, locked: false, cleanup: true });
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1], { left: kept, locked: true });
  assert.deepEqual([disks.disksBefore, disks.disksAfter], [[{ drive: 'D', freeBytes: 1 }], [{ drive: 'D', freeBytes: 2 }]]);
});

test('Windows run profile names what appeared in or vanished from the home folders and registry, not just the counts', runOptions, t => {
  const base = scratch(t, 'windows-profile-names-');
  const result = windowsRun(`${runHarness}
seen=[]
def snapshot(self):
    seen.append(1)
    first=len(seen)==1
    home=['AppData','gone.txt','keep'] if first else ['AppData','keep','new.txt']
    local=['Programs','Temp']
    registry=['Classes','Microsoft','OldVendor'] if first else ['Classes','Classes\\\\kiro','Microsoft','Zed']
    return {'directories':[{'path':'D:/profile','names':home},{'path':'D:/profile/Local','names':local}],
            'registry':registry,'disks':[]}
Native.profile_snapshot=snapshot
outcome=attempt(fresh('names'))
outcome['profile']=json.loads((state['root']/'windows-check-results/control/profile.json').read_text())
print(json.dumps(outcome))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  const { profile, ...outcome } = JSON.parse(result.stdout);
  assert.deepEqual(outcome, { code: 0, error: null, left: kept, locked: false, cleanup: true });
  assert.deepEqual(profile.directories, [
    { path: 'D:/profile', before: 3, after: 3, sameNames: false, added: ['new.txt'], removed: ['gone.txt'] },
    { path: 'D:/profile/Local', before: 2, after: 2, sameNames: true, added: [], removed: [] },
  ]);
  assert.deepEqual(profile.registry, { before: 3, after: 4, sameNames: false, added: ['Classes\\kiro', 'Zed'], removed: ['OldVendor'] });
});

test('Windows run root cleanup removes links without touching what they point to', runOptions, t => {
  const base = scratch(t, 'windows-prune-link-');
  const result = windowsRun(`${runHarness}
request=fresh('linked')
root=state['root']
outside=base/'outside';outside.mkdir();(outside/'keep.txt').write_text('top')
deep=base/'outside-deep';deep.mkdir();(deep/'keep.txt').write_text('deep')
os.symlink(outside,root/'outside-link',target_is_directory=True)
skills=root/'mousecrew-root-tests-x'/'.claude';skills.mkdir()
os.symlink(deep,skills/'skills',target_is_directory=True)
outcome=attempt(request)
outcome['outside']=[(outside/'keep.txt').read_text(),(deep/'keep.txt').read_text()]
print(json.dumps(outcome))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { code: 0, error: null, left: kept, locked: false, cleanup: true, outside: ['top', 'deep'] });
});

test('Windows run root cleanup and stale-run cleanup delete read-only files and still surface other errors', runOptions, t => {
  const base = scratch(t, 'windows-prune-readonly-');
  const result = windowsRun(`${runHarness}
real_unlink=os.unlink
def unlink(path,*,dir_fd=None):
    if os.path.basename(path)=='busy.txt':raise OSError(16,'Resource busy',str(path))
    if not os.stat(path,dir_fd=dir_fd,follow_symlinks=False).st_mode&stat.S_IWRITE:raise PermissionError(13,'Access is denied',str(path))
    real_unlink(path,dir_fd=dir_fd)
os.unlink=unlink
def readonly(path):
    path.parent.mkdir(parents=True,exist_ok=True);path.write_text('pack');path.chmod(0o444)
request=fresh('readonly')
root=state['root']
readonly(root/'repo-copy'/'.git'/'objects'/'pack'/'p.pack');readonly(root/'readonly.bundle')
outcome={'run':attempt(request)}
request=fresh('busy')
root=state['root']
(root/'held').mkdir();(root/'held'/'busy.txt').write_text('x')
outcome['busy']=attempt(request)
outcome['busy']['report']=json.loads((root/'windows-check-results/control/prune.json').read_text())['failures'][0].startswith(str(root/'held'/'busy.txt'))
class StaleNative:
    def process(self,pid):return {'pid':pid,'active':True,'created100ns':'1'} if pid==os.getpid() else None
    def job_pids(self,name):return []
    def root_facts(self,path,directory):return True,[]
class StaleModule:
    TEST_DIRECTORY=str(base)
    def utc_now():return 'now'
def stale(name,blocker):
    directory=base/name;old='3'*32;root=directory/'runs'/run_id;root.mkdir(parents=True)
    readonly(directory/'runs'/old/'repo'/'.git'/'objects'/'pack'/'p.pack')
    if blocker:(directory/'runs'/old/'busy.txt').write_text('x')
    r.save(directory/'run.lock',{'pid':999999,'created100ns':'5','runId':old,'user':'u','startedAt':'then'})
    try:
        lock,own=real_acquire(StaleNative(),StaleModule,{'runId':run_id},root,directory,0)
        return {'stale':(directory/'runs'/old).exists(),'owner':r.read(lock)['runId']==run_id}
    except Exception as failure:return {'error':type(failure).__name__,'stale':(directory/'runs'/old).exists()}
outcome['stale']=stale('stale',False)
outcome['staleBusy']=stale('stale-busy',True)
print(json.dumps(outcome))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Run root cleanup left: \S+busy\.txt: \[Errno 16\] Resource busy/);
  assert.deepEqual(JSON.parse(result.stdout), {
    run: { code: 0, error: null, left: kept, locked: false, cleanup: true },
    busy: { code: 0, error: null, left: ['held', ...kept].sort(), locked: false, cleanup: true, report: true },
    stale: { stale: false, owner: true },
    staleBusy: { error: 'OSError', stale: true },
  });
});

const untouched = ['candidate.bundle', 'fake-bin', 'local-native.py', 'local-windows.py', 'lock-owner.json', 'mousecrew-root-tests-x', 'repo', 'request.json', 'root-acl.json', 'windows-check-results'];

test('Windows run keeps its root and its lock when a process cleanup step fails', runOptions, t => {
  const base = scratch(t, 'windows-prune-processes-');
  const result = windowsRun(`${runHarness}
outcome={}
for step in ['wait_job_empty','remove_task','stop_children']:
    def fail(self,*arguments,**options):raise RuntimeError('Owned Job still contains a process: '+step)
    Module.WindowsNative=type('Stuck',(Native,),{step:fail})
    outcome[step]=attempt(fresh(step))
    saved=json.loads((state['root']/'windows-check-results/control/cleanup-error.json').read_text())
    outcome[step]['saved']=[saved['type'],saved['message'],saved['where'][0].split(':')[0],saved['where'][0].split(' ')[1]]
print(json.dumps(outcome))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  const stuck = step => ({ code: null, error: 'RuntimeError', left: untouched, locked: true, cleanup: false,
    saved: ['RuntimeError', 'Owned Job still contains a process: ' + step, 'local-windows.py', 'run'] });
  assert.deepEqual(JSON.parse(result.stdout), {
    wait_job_empty: stuck('wait_job_empty'), remove_task: stuck('remove_task'), stop_children: stuck('stop_children'),
  });
});

test('Windows run deletes nothing when its root has been replaced by a link outside the test directory', runOptions, t => {
  const base = scratch(t, 'windows-prune-swapped-');
  const result = windowsRun(`${runHarness}
victim=base/'victim';(victim/'sub').mkdir(parents=True)
(victim/'precious.txt').write_text('keep me');(victim/'sub'/'inner.txt').write_text('inner')
def swapped(request,root,control):
    repo=clone(request,root,control)
    moved=root.with_name('moved');root.rename(moved);os.symlink(victim,root,target_is_directory=True)
    return moved/'repo'
r.clone=swapped
outcome=attempt(fresh('swapped'))
print(json.dumps({'code':outcome['code'],'locked':outcome['locked'],'victim':[(victim/'precious.txt').read_text(),(victim/'sub'/'inner.txt').read_text()]}))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Run root cleanup left: run root crosses a reparse point at \S+swapped\/runs\/2{32}/);
  assert.deepEqual(JSON.parse(result.stdout), { code: 0, locked: false, victim: ['keep me', 'inner'] });
});

test('Windows run root cleanup unlinks write-protected links without changing what they point to', chmodOptions, t => {
  const base = scratch(t, 'windows-prune-protected-');
  const result = windowsRun(`${runHarness}
real_unlink=os.unlink
def unlink(path,*,dir_fd=None):
    if not os.stat(path,dir_fd=dir_fd,follow_symlinks=False).st_mode&stat.S_IWRITE:raise PermissionError(13,'Access is denied',str(path))
    real_unlink(path,dir_fd=dir_fd)
os.unlink=unlink
request=fresh('protected')
root=state['root']
outside=base/'outside';outside.mkdir();(outside/'keep.txt').write_text('top');outside.chmod(0o755)
for link in [root/'outside-link',root/'mousecrew-root-tests-x'/'skills']:
    os.symlink(outside,link,target_is_directory=True);os.chmod(link,0o555,follow_symlinks=False)
outcome=attempt(request)
outcome['outside']=[oct(stat.S_IMODE(outside.stat().st_mode)),(outside/'keep.txt').read_text()]
print(json.dumps(outcome))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { code: 0, error: null, left: kept, locked: false, cleanup: true, outside: ['0o755', 'top'] });
});

test('Windows run refuses Python older than 3.13 before touching its root or the lock', options, t => {
  const base = scratch(t, 'windows-prune-python-');
  const result = windowsRun(`${runHarness}
import types
request=fresh('old-python')
before=sorted(p.name for p in state['root'].iterdir())
r.sys=types.SimpleNamespace(version_info=(3,12,9))
try:r.run(request);message=None
except RuntimeError as failure:message=str(failure)
print(json.dumps({'message':message,'same':sorted(p.name for p in state['root'].iterdir())==before,'locked':(state['directory']/'run.lock').exists()}))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { message: 'Windows run requires Python 3.13 or newer; this is 3.12', same: true, locked: false });
});

test('Windows run root cleanup and stale-run cleanup hand extended-length paths to rmtree and unlink on Windows', runOptions, t => {
  const base = scratch(t, 'windows-prune-extended-');
  const result = windowsRun(`import shutil
from pathlib import Path
base=Path(sys.argv[2])
prefix=chr(92)*2+'?'+chr(92)
seen=[]
real_rmtree,real_unlink=shutil.rmtree,os.unlink
def strip(path):return str(path)[len(prefix):] if str(path).startswith(prefix) else str(path)
def rmtree(path,*arguments,**options):
    seen.append(['rmtree',str(path)]);real_rmtree(strip(path),*arguments,**options)
def unlink(path,*arguments,**options):
    if 'dir_fd' not in options:seen.append(['unlink',str(path)])
    real_unlink(strip(path),*arguments,**options)
root=base/'dir'/'runs'/('2'*32)
(root/'windows-check-results').mkdir(parents=True)
for name in ['local-native.py','lock-owner.json','file.txt']:(root/name).write_text('{}')
(root/'deep'/'a').mkdir(parents=True);(root/'deep'/'a'/'b.txt').write_text('x')
old='3'*32
(base/'dir'/'runs'/old/'repo').mkdir(parents=True);(base/'dir'/'runs'/old/'repo'/'pack').write_text('x')
r.save(base/'dir'/'run.lock',{'pid':999999,'created100ns':'5','runId':old,'user':'u','startedAt':'then'})
class StaleNative:
    def process(self,pid):return {'pid':pid,'active':True,'created100ns':'1'} if pid==os.getpid() else None
    def job_pids(self,name):return []
    def root_facts(self,path,directory):return True,[]
class StaleModule:
    TEST_DIRECTORY=str(base)
    def utc_now():return 'now'
shutil.rmtree,os.unlink,os.name=rmtree,unlink,'nt'
failures=r.prune(root)
r.acquire(StaleNative(),StaleModule,{'runId':'2'*32},root,base/'dir',0)
shutil.rmtree,os.unlink,os.name=real_rmtree,real_unlink,'posix'
print(json.dumps({'failures':failures,'left':sorted(p.name for p in root.iterdir()),'stale':(base/'dir'/'runs'/old).exists(),
    'seen':sorted([kind,path.startswith(prefix),str(Path(strip(path)).relative_to(base))] for kind,path in seen if Path(strip(path)).name!='run.lock')}))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    failures: [], left: ['local-native.py', 'lock-owner.json', 'windows-check-results'], stale: false,
    seen: [
      ['rmtree', true, `dir/runs/${'2'.repeat(32)}/deep`],
      ['rmtree', true, `dir/runs/${'3'.repeat(32)}`],
      ['unlink', true, `dir/runs/${'2'.repeat(32)}/file.txt`],
    ],
  });
});

test('Windows run root cleanup removes a top-level file link itself, not the file outside it points to, on Windows', options, t => {
  const base = scratch(t, 'windows-prune-extended-link-');
  const result = windowsRun(`import shutil
from pathlib import Path
base=Path(sys.argv[2])
prefix=chr(92)*2+'?'+chr(92)
real_rmtree,real_unlink=shutil.rmtree,os.unlink
def strip(path):return str(path)[len(prefix):] if str(path).startswith(prefix) else str(path)
def rmtree(path,*arguments,**options):real_rmtree(strip(path),*arguments,**options)
def unlink(path,*arguments,**options):real_unlink(strip(path),*arguments,**options)
root=base/'dir'/'runs'/('2'*32)
(root/'windows-check-results').mkdir(parents=True)
for name in ['local-native.py','lock-owner.json']:(root/name).write_text('{}')
outside=base/'outside.txt';outside.write_text('keep')
os.symlink(outside,root/'outside-link')
shutil.rmtree,os.unlink,os.name=rmtree,unlink,'nt'
failures=r.prune(root)
shutil.rmtree,os.unlink,os.name=real_rmtree,real_unlink,'posix'
print(json.dumps({'failures':failures,'left':sorted(p.name for p in root.iterdir()),'outside':outside.read_text() if outside.exists() else None}))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { failures: [], left: ['local-native.py', 'lock-owner.json', 'windows-check-results'], outside: 'keep' });
});


test('Windows phase job-final writes measured counts, not a hardcoded zero', runOptions, t => {
  const base = scratch(t, 'windows-job-final-measured-');
  const result = windowsRun(`import types,subprocess as real_subprocess
from pathlib import Path
root=Path(sys.argv[2])/'runs'/'measured'
control=root/'windows-check-results'/'control'
control.mkdir(parents=True)
(control/'root-acl.json').write_text('{}')
class Native:
    def __init__(self):self.measure_calls=0;self.order=[]
    def job_open(self,name,access=4):return {'handle':name}
    def job_measure(self,handle):
        self.measure_calls+=1;self.order.append('measure')
        return [{'pid':111,'created100ns':'1','createdAt':'t','active':True,'cmd':'node --test'}] if self.measure_calls==1 else []
    def job_terminate(self,handle):self.order.append('terminate')
    def job_close(self,handle):pass
    def job_pids(self,name,terminate=False):return []
class Proc:
    def __init__(self):self.polls=0
    def poll(self):
        self.polls+=1
        return None if self.polls<2 else 0
    def wait(self,timeout=None):return 0
    returncode=0
def fake_popen(*a,**k):
    (control/'build-worker.json').write_text(json.dumps({'exitCode':0,'seconds':1}))
    return Proc()
r.subprocess=types.SimpleNamespace(Popen=fake_popen,list2cmdline=lambda x:' '.join(x),DEVNULL=real_subprocess.DEVNULL,STDOUT=real_subprocess.STDOUT,PIPE=real_subprocess.PIPE,run=real_subprocess.run,check_output=real_subprocess.check_output)
guard=type('Guard',(),{'poll':lambda self:None})()
native=Native()
r.phase_run(native,{'runId':'measured'},root,{'phase':'build','seconds':5},guard)
final=json.loads((control/'build-job-final.json').read_text())
print(json.dumps({'acquired':final.get('acquired'),'firstCount':final.get('firstCount'),'finalCount':final.get('finalCount'),
  'remaining':final.get('remainingProcesses'),'firstHasCmd':bool(final.get('first') and final['first'][0].get('cmd')),
  'secondRecorded':'second' in final,'stopped':final.get('stopped'),'order':native.order[:3]}))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    acquired: true, firstCount: 1, finalCount: 0, remaining: 0, firstHasCmd: true, secondRecorded: true, stopped: false,
    order: ['measure', 'terminate', 'measure'],
  });
});

test('Windows run reaches process cleanup even when the coordinator dies mid-write', runOptions, t => {
  const base = scratch(t, 'windows-die-midwrite-');
  const result = windowsRun(`import io,contextlib
${runHarness}
calls=[]
def stop(self,name):
    calls.append(name)
    return {'remainingChildren': 0}
state['message']=None
Module.WindowsNative=type('Jobless',(type('W',(Native,),{'job_open':lambda self,name,access=4:None,'job_measure':lambda self,handle:[],'job_terminate':lambda self,handle:None,'job_close':lambda self,handle:None,'stop_children':stop}),),{})
import types as _t,subprocess as _sp
class _Proc:
    def poll(self):return 0
    def wait(self,timeout=None):return 0
    returncode=0
def _popen(*a,**k):
    (state['root']/'windows-check-results/control/build-worker.json').write_text(json.dumps({'exitCode':0,'seconds':1}))
    return _Proc()
r.subprocess=_t.SimpleNamespace(Popen=_popen,list2cmdline=lambda x:' '.join(x),DEVNULL=_sp.DEVNULL,STDOUT=_sp.STDOUT,PIPE=_sp.PIPE,run=_sp.run,check_output=_sp.check_output)
node.write_text("""#!/bin/sh
if [ "$1" = "--version" ]; then echo v22.19.0; exit 0; fi
if [ "$2" = "--plan" ]; then echo '{"phases":[{"phase":"build","seconds":5}]}'; exit 0; fi
exit 0
""")
node.chmod(0o755)
class DyingWriter:
    def write(self,text):
        if 'build: exit' in text:raise OSError(22,'Invalid argument')
        return len(text)
    def flush(self):pass
def attempt_dying(request):
    try:
        with contextlib.redirect_stdout(DyingWriter()):code,error=r.run(request),None
    except Exception as failure:code,error=None,type(failure).__name__;state['message']=str(failure)
    root=state['root']
    return {'code':code,'error':error,'left':sorted(p.name for p in root.iterdir()),'locked':(state['directory']/'run.lock').exists(),
            'cleanup':(root/'windows-check-results/control/cleanup.json').exists()}
outcome=attempt_dying(fresh('dying'))
control=state['root']/'windows-check-results/control'
err=control/'error.json'
saved=json.loads(err.read_text()) if err.exists() else None
print(json.dumps({'stopChildrenCalled':'Global\\mousecrew-windows-control' in calls,'errorJsonType':saved['type'] if saved else None,
  'errorIsOSError':saved['type'] if saved else None,'outcomeError':outcome['error'],'locked':outcome['locked'],
  'whereHasRunFrame':bool(saved and any(frame.endswith(' run') for frame in saved['where']))}))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    stopChildrenCalled: true, errorJsonType: 'OSError', errorIsOSError: 'OSError', outcomeError: 'OSError', locked: false,
    whereHasRunFrame: true,
  });
});

test('Windows run stops the current phase and finishes as stopped when a stop request arrives mid-phase', runOptions, t => {
  const base = scratch(t, 'windows-stop-midphase-');
  const result = windowsRun(`import types,subprocess as real_subprocess
${runHarness}
class Native2(Native):
    def job_open(self,name,access=4):return {'handle':name}
    def job_measure(self,handle):return []
    def job_terminate(self,handle):pass
    def job_close(self,handle):pass
Module.WindowsNative=Native2
node.write_text("""#!/bin/sh
if [ "$1" = "--version" ]; then echo v22.19.0; exit 0; fi
if [ "$2" = "--plan" ]; then echo '{"phases":[{"phase":"build","seconds":60}]}'; exit 0; fi
exit 0
""")
node.chmod(0o755)
class Proc:
    def __init__(self):self.alive=True
    def poll(self):return None if self.alive else 0
    def wait(self,timeout=None):self.alive=False;return 0
    returncode=0
proc=Proc()
def fake_popen(*a,**k):
    (state['root']/'windows-check-results/control').mkdir(parents=True,exist_ok=True)
    (state['root']/'windows-check-results/control/build-worker.json').write_text(json.dumps({'exitCode':None,'stopped':True,'note':'worker stub: stopped before writing tests result'}))
    r.save(state['root']/'windows-check-results/control/stop-request.json',{'at':'now','runId':run_id})
    return proc
r.subprocess=types.SimpleNamespace(Popen=fake_popen,list2cmdline=lambda x:' '.join(x),DEVNULL=real_subprocess.DEVNULL,STDOUT=real_subprocess.STDOUT,PIPE=real_subprocess.PIPE,run=real_subprocess.run,check_output=real_subprocess.check_output)
request=fresh('stopped')
outcome=attempt(request)
stopped=state['root']/'windows-check-results/control/stopped.json'
worker=state['root']/'windows-check-results/control/build-worker.json'
print(json.dumps({'stoppedWritten':stopped.exists(),'stoppedPhase':json.loads(stopped.read_text())['phase'] if stopped.exists() else None,
  'workerMarkedStopped':json.loads(worker.read_text()).get('stopped') if worker.exists() else None,
  'code':outcome['code'],'locked':outcome['locked'],'cleanup':outcome['cleanup']}))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    stoppedWritten: true, stoppedPhase: 'build', workerMarkedStopped: true, code: 0, locked: false, cleanup: true,
  });
});

test('Mac stop treats a missing coordinator identity as unknown, never as exited', runOptions, t => {
  // B1：排队期 owner/plan 还没生成时，stop 不能回「协调器已退出」。
  // 抠出 local-mac.py 里 stop 的内嵌脚本，配替身 native（job 全空、锁没有、scan 由桩控制）直接 exec。
  const base = scratch(t, 'windows-stop-unknown-');
  const script = `
import base64, importlib.util, io, json, pathlib, subprocess, sys, time
source = pathlib.Path(sys.argv[1]).read_text(encoding='utf-8')
anchor = source.index('stop-request.json')
start = source.rindex('    script = """import base64', 0, anchor) + len('    script = """')
end = source.index('""".replace(\\'PAYLOAD\\'', anchor)
script = source[start:end]
root = pathlib.Path(sys.argv[2])
(root / 'local-native.py').write_text('', encoding='utf-8')
scenario = sys.argv[3]
alive = scenario == 'scan-finds-coordinator'
native = """
import datetime, json
def utc_now():return 'now'
class WindowsNative:
    def process(self,pid):return {'pid':pid,'created100ns':'1','createdAt':'t','active':True} if pid==4242 else None
    def job_pids(self,name,terminate=False):return []
    def powershell_json(self,script,environment=None):
        if SCANERROR:raise RuntimeError('simulated scan failure')
        if UNREADABLE:return json.loads('[{"ProcessId":7')
        if ALIVE:return [{'ProcessId':777,'CommandLine':'python local-windows.py --request D:/x/runs/RUNIDX/x'}]
        # 照 Windows PowerShell 5.1：一条没匹配上时，管道接 ConvertTo-Json 什么都不打；先拢成数组的写法打 []。
        return json.loads("[]" if "if($rows.Count -eq 0){'[]'}" in script else "")
""".replace('ALIVE', 'True' if alive else 'False').replace('SCANERROR', 'True' if scenario=='scan-errors-out' else 'False').replace('UNREADABLE', 'True' if scenario=='scan-unreadable' else 'False').replace('RUNIDX', 'runx')
(root / 'local-native.py').write_text(native, encoding='utf-8')
payload = base64.b64encode(json.dumps({'root': str(root), 'runId': 'runx', 'directory': str(root.parent), 'timeout': 6}).encode()).decode()
code = script.replace('PAYLOAD', payload)
capture = io.StringIO()
hold = sys.stdout
sys.stdout = capture
exit_code = None
try:
    exec(compile(code, 'stop-script', 'exec'), {'__name__': '__main__'})
except SystemExit as error:
    exit_code = error.code
sys.stdout = hold
print(capture.getvalue().strip().splitlines()[-1] if capture.getvalue().strip() else 'NOOUTPUT')
print('EXIT', exit_code)
`;
  const run = (scenario) => {
    const dir = path.join(base, scenario);
    fs.mkdirSync(dir, { recursive: true });
    const result = spawnSync('python3', ['-B', '-I', '-c', script, path.join(scripts, 'local-mac.py'), dir, scenario], { encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trim().split('\n');
    return { report: JSON.parse(lines[lines.length - 2]), exit: Number(lines[lines.length - 1].split(' ')[1]) };
  };
  const gone = run('scan-finds-nothing');
  assert.equal(gone.exit, 0, 'scan positively finds no coordinator: it really is gone');
  assert.equal(gone.report.stopped, true);
  const found = run('scan-finds-coordinator');
  assert.equal(found.exit, 2, 'a coordinator matching the run id is still alive: not finished');
  assert.equal(found.report.coordinatorExited, false);
  assert.ok(Array.isArray(found.report.coordinatorScan) && found.report.coordinatorScan[0].pid === 777, 'timeout report names the alive coordinator process');
  const unknown = run('scan-errors-out');
  assert.equal(unknown.exit, 2, 'scan failure means unknown, and unknown must never exit 0 as finished');
  assert.equal(unknown.report.stopped, false);
  assert.equal(unknown.report.coordinatorUnknown, true, 'unknown is reported as unknown, not as exited');
  assert.notEqual(unknown.report.coordinatorExited, true);
  const unreadable = run('scan-unreadable');
  assert.equal(unreadable.exit, 2, 'an answer that cannot be read is not mistaken for an empty process table');
  assert.equal(unreadable.report.coordinatorUnknown, true);
});

test('Windows phase worker writes stopped without starting tests when the stop file predates the job', runOptions, t => {
  // B2：停文件比建 Job 早到——worker 自查、不起测试、写 stopped。
  const base = scratch(t, 'windows-worker-early-stop-');
  const result = windowsRun(`${runHarness}
request=fresh('earlystop')
control=state['root']/'windows-check-results/control'
control.mkdir(parents=True,exist_ok=True)
config=control/'build-request.json'
r.save(config,{'request':request,'phase':{'phase':'build','seconds':5}})
calls=[]
def run_command(self,*a,**k):
    calls.append('run_command')
    return {'exitCode':0}
Native.run_command=run_command
Native.drop_backup_privileges=lambda self:{'failure':None}
Native.identity=lambda self:{'sshName':'u','consoleSession':1}
Module.WindowsNative=Native
stop_file=control/'stop-request.json'
stop_file.write_text('{}')
r.worker(json.loads(config.read_text()))
worker_file=control/'build-worker.json'
saved=json.loads(worker_file.read_text()) if worker_file.exists() else None
print(json.dumps({'workerWritten':worker_file.exists(),'stopped':saved.get('stopped') if saved else None,
  'note':saved.get('note') if saved else None,'testsStarted':'run_command' in calls}))`, [base], base);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    workerWritten: true, stopped: true,
    note: 'stop requested before the phase job was created; no tests were started', testsStarted: false,
  });
});

test('Windows phase run does not wait for a worker its own job termination already killed', runOptions, t => {
  // B2 第二退：worker 是 Job 成员，job_terminate 连它一起杀——死了还等满段时限是白等。
  // 虚拟时钟：终止发生在 0 秒，收尾必须在几秒内回来，且 worker.json 照实写「随 Job 一起被终止」。
  const base = scratch(t, 'windows-terminated-worker-');
  const probe = `
import contextlib, importlib.util, io, json, pathlib, sys
from unittest.mock import patch
base = pathlib.Path(sys.argv[2])
spec = importlib.util.spec_from_file_location('coord', sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
for runaway in [True, False]:
    root = base / ('runaway' if runaway else 'receipt')
    control = root / 'windows-check-results/control'
    control.mkdir(parents=True)
    class Clock:
        def __init__(self): self.now = 0.0
        def monotonic(self): return self.now
        def sleep(self, n): self.now += n
    clock = Clock()
    class Native:
        def __init__(self): self.killed_at = None
        def identity(self): return {'sshName': 'fake', 'consoleSession': 1}
        @contextlib.contextmanager
        def task(self, *args):
            (control / 'stop-request.json').write_text('{}')
            yield {'name': 'fake'}
        def job_open(self, name, access=4):
            if not runaway:
                (control / 'renderer-tests-worker.json').write_text(json.dumps({'exitCode': 124, 'stopped': True, 'seconds': 1}))
            return 'phase-job'
        def job_measure(self, h): return [{'pid': 888, 'created100ns': '100', 'cmd': 'fake worker'}] if self.killed_at is None else []
        def job_terminate(self, h): self.killed_at = clock.now
        def job_close(self, h): pass
    native = Native()
    with patch.object(r, 'time', clock):
        try:
            r.phase_run(native, {'runId': 'probe'}, root, {'phase': 'renderer-tests', 'seconds': 3000}, type('G', (), {'poll': lambda self: None})())
        except r.StopRequested:
            pass
    worker_file = control / 'renderer-tests-worker.json'
    worker = json.loads(worker_file.read_text()) if worker_file.exists() else None
    print(json.dumps({
        'runaway': runaway,
        'waitAfterTermination': round(clock.now - (native.killed_at or 0), 2),
        'error': (worker or {}).get('error'),
        'exitCode': (worker or {}).get('exitCode'),
    }))
`;
  const result = spawnSync('python3', ['-B', '-I', '-c', probe, coordinator, base], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  const [runaway, receipt] = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(runaway.waitAfterTermination < 30, `terminated worker must not be waited out to the phase deadline, waited ${runaway.waitAfterTermination}`);
  assert.match(runaway.error, /terminated with it/, 'worker.json says plainly the worker died with the job');
  assert.equal(runaway.exitCode, null);
  assert.ok(receipt.waitAfterTermination < 30, 'a receipt written before termination is picked up immediately');
  assert.equal(receipt.exitCode, 124, 'the real receipt is used as-is');
  assert.equal(receipt.error, null, 'no fabricated error on a real receipt');
});

function makeTriageFixture(t) {
  const base = scratch(t, 'windows-triage-');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'test'));
  fs.writeFileSync(path.join(repo, 'src/util.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(repo, 'src/app.js'), 'module.exports = 2;\n');
  fs.writeFileSync(path.join(repo, 'test/a.test.js'), "const assert = require('node:assert/strict');\nrequire('node:test')('a', () => assert.equal(1, 1));\n");
  fs.writeFileSync(path.join(repo, 'test/b.test.js'), "const assert = require('node:assert/strict');\nrequire('../src/app.js');\nrequire('node:test')('b', () => assert.equal(1, 1));\n");
  const env = { ...process.env, HOME: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const git = (args) => {
    const result = spawnSync('git', ['-C', repo, ...args], { env, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, args.join(' ') + ': ' + result.stderr);
    return result.stdout.trim();
  };
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=F', '-c', 'user.email=f@x.invalid', 'commit', '-qm', 'base']]) git(args);
  git(['branch', '-M', 'main']);
  const winRoot = 'D:\\mousecrew-test\\lane\\runs\\rr\\repo\\';
  const known = {
    'test/a.test.js': { why: 'Windows 测试机时红时绿', fix: '线「壳子 · 测试偶发红」第 21 项' },
    'test/b.test.js': { why: '撞 90 秒墙', fix: '线「壳子 · 两个系统」第 40 项' },
  };
  fs.mkdirSync(path.join(repo, 'scripts/windows-check'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'scripts/windows-check/known-reds.json'), JSON.stringify(known));
  git(['add', '.']);
  git(['-c', 'user.name=F', '-c', 'user.email=f@x.invalid', 'commit', '-qm', 'list']);
  const mainHead = git(['rev-parse', 'HEAD']);
  git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  // 候选提交：只改 src/util.js（不被任何测试引用 ⇒ 牵到集为空）
  fs.writeFileSync(path.join(repo, 'src/util.js'), 'module.exports = 2;\n');
  git(['add', '.']);
  git(['-c', 'user.name=F', '-c', 'user.email=f@x.invalid', 'commit', '-qm', 'candidate']);
  const candidate = git(['rev-parse', 'HEAD']);
  const writeOutput = (directory, { tests = {}, lane = [] }) => {
    for (const [phase, data] of Object.entries(tests)) {
      const target = path.join(directory, phase);
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, 'summary.json'), JSON.stringify({ phase, ok: false, tests: data }));
    }
    fs.mkdirSync(path.join(directory, 'summary'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'summary/run-summary.json'), JSON.stringify(lane));
    return directory;
  };
  return { base, repo, env, candidate, mainHead, winRoot, writeOutput };
}

function triageOn(fixture, output) {
  const code = `import importlib.util,sys
s=importlib.util.spec_from_file_location('mac',sys.argv[1])
m=importlib.util.module_from_spec(s)
exec(compile(s.loader.get_source(s.name),sys.argv[1],'exec'),m.__dict__)
print(m.triage_results(sys.argv[2],sys.argv[3],sys.argv[4],None))`;
  const result = spawnSync('python3', ['-B', '-I', '-c', code, path.join(scripts, 'local-mac.py'), output, fixture.repo, fixture.candidate],
    { env: fixture.env, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  return { line: result.stdout.trim(), verdict: JSON.parse(fs.readFileSync(path.join(output, 'triage.json'), 'utf8')) };
}

test('Windows triage notes list reds this order did not touch, and blocks everything else', options, t => {
  // 分诊五格：名单上且没牵到 ⇒ 只记；名单上但牵到 ⇒ 挡；不在名单上 ⇒ 挡；段没跑完 ⇒ 挡且一份不记；
  // 候选自己往名单加的行不算数（名单只从 origin/main 读）。
  const fixture = makeTriageFixture(t);
  const winA = fixture.winRoot + 'test\\a.test.js';
  const winB = fixture.winRoot + 'test\\b.test.js';
  const winC = fixture.winRoot + 'test\\c.test.js';
  const fail = file => ({ file, test: 'x', error: 'boom' });
  const output = fixture.writeOutput(path.join(fixture.base, 'out-a'), {
    tests: { 'root-tests': { complete: true, failedFiles: [fail(winA)], unreportedFiles: [] } },
    lane: [{ phase: 'root-tests', ok: false }, { phase: 'install-root', ok: true }, { phase: 'renderer-tests', skipped: true, reason: 'renderer-tests is not run on the backend lane' }],
  });
  const first = triageOn(fixture, output);

  assert.match(first.line, /^Windows 分诊：/);
  assert.match(first.line, /没有挡交审的红/);
  assert.match(first.line, /只记 1 份（test\/a\.test\.js — 线「壳子 · 测试偶发红」第 21 项）/);
  assert.match(first.line, /起点 [0-9a-f]{7}/);
  assert.match(first.line, new RegExp('名单 ' + fixture.mainHead.slice(0, 7)));
  assert.equal(first.verdict.blocking.length, 0);
  assert.equal(first.verdict.noted[0].file, 'test/a.test.js');
  const outputC = fixture.writeOutput(path.join(fixture.base, 'out-c'), {
    tests: { 'root-tests': { complete: true, failedFiles: [fail(winC)], unreportedFiles: [] } },
  });
  const foreign = triageOn(fixture, outputC);
  assert.match(foreign.line, /挡交审 1 份（test\/c\.test\.js）/);
  assert.equal(foreign.verdict.blocking[0].why, '不在名单上');
  // 段被掐（complete 为假）⇒ 这段「没跑完」，整段的红一份都不算只记；这里 renderer-tests 不在 backend 车道，不算没跑完。
  const outputIncomp = fixture.writeOutput(path.join(fixture.base, 'out-inc'), {
    tests: { 'root-tests': { complete: false, failedFiles: [fail(winA)], unreportedFiles: [winA] } },
    lane: [{ phase: 'renderer-tests', skipped: true, reason: 'renderer-tests is not run on the backend lane' }],
  });
  const incomplete = triageOn(fixture, outputIncomp);
  assert.match(incomplete.line, /没跑完的段：root-tests/);
  assert.ok(!/renderer-tests/.test(incomplete.line), '不在车道上的段不算没跑完');
  assert.equal(incomplete.verdict.noted.length, 0, '段没跑完一份都不记');
  assert.equal(incomplete.verdict.blocking.length, 0, '没跑完的段里的红不重复算挡');
  const outputLane = fixture.writeOutput(path.join(fixture.base, 'out-lane'), {
    tests: { 'root-tests': { complete: true, failedFiles: [], unreportedFiles: [] } },
    lane: [{ phase: 'backend', ok: false, error: 'x' }, { phase: 'terminal', skipped: true }],
  });
  const lane = triageOn(fixture, outputLane);
  assert.match(lane.line, /没过的其它段：backend/);
  assert.ok(!/terminal/.test(lane.line), '跳过的段不算没过');
});

test('Windows triage blocks a listed red this order touched, and candidate list rows do not count', options, t => {
  const fixture = makeTriageFixture(t);
  const winB = fixture.winRoot + 'test\\b.test.js';
  const winC = fixture.winRoot + 'test\\c.test.js';
  const fail = file => ({ file, test: 'x', error: 'boom' });
  // 候选改 src/app.js，test/b.test.js 引它 ⇒ b 被牵到；再把 c 加进候选自己的名单 ⇒ 不算数。
  fs.writeFileSync(path.join(fixture.repo, 'src/app.js'), 'module.exports = 3;\n');
  const listPath = path.join(fixture.repo, 'scripts/windows-check/known-reds.json');
  const list = JSON.parse(fs.readFileSync(listPath, 'utf8'));
  list['test/c.test.js'] = { why: '候选自己加的', fix: '没有' };
  fs.writeFileSync(listPath, JSON.stringify(list));
  fs.writeFileSync(path.join(fixture.repo, 'test/c.test.js'), "require('node:test')('c', () => {});\n");
  for (const args of [['add', '.'], ['-c', 'user.name=F', '-c', 'user.email=f@x.invalid', 'commit', '-qm', 'candidate2']]) {
    const result = spawnSync('git', ['-C', fixture.repo, ...args], { env: fixture.env, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
  }
  fixture.candidate = spawnSync('git', ['-C', fixture.repo, 'rev-parse', 'HEAD'], { env: fixture.env, encoding: 'utf8' }).stdout.trim();
  const output = fixture.writeOutput(path.join(fixture.base, 'out-b'), {
    tests: { 'root-tests': { complete: true, failedFiles: [fail(winB), fail(winC)], unreportedFiles: [] } },
  });
  const touched = triageOn(fixture, output);
  assert.match(touched.line, /挡交审 2 份/);
  assert.match(touched.line, /test\/b\.test\.js/);
  assert.match(touched.line, /test\/c\.test\.js/);
  const rows = Object.fromEntries(touched.verdict.blocking.map(row => [row.file, row.why]));
  assert.equal(rows['test/b.test.js'], '在名单上但这一轮牵到了它');
  assert.equal(rows['test/c.test.js'], '不在名单上', '候选自己往名单加的 c 不算数');
  assert.equal(touched.verdict.knownRedsCommit, fixture.mainHead, '名单只从远端默认分支的最新提交读');
});

test('Windows triage counts only direct links: a listed red reached through another backend file is noted, the file it names or a bundled renderer change blocks', options, t => {
  const fixture = makeTriageFixture(t);
  const commit = (message, files) => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(fixture.repo, name)), { recursive: true });
      fs.writeFileSync(path.join(fixture.repo, name), text);
    }
    for (const args of [['add', '.'], ['-c', 'user.name=F', '-c', 'user.email=f@x.invalid', 'commit', '-qm', message]]) {
      const result = spawnSync('git', ['-C', fixture.repo, ...args], { env: fixture.env, encoding: 'utf8', timeout: 10000 });
      assert.equal(result.status, 0, result.stderr);
    }
    return spawnSync('git', ['-C', fixture.repo, 'rev-parse', 'HEAD'], { env: fixture.env, encoding: 'utf8' }).stdout.trim();
  };
  const listPath = 'scripts/windows-check/known-reds.json';
  const list = JSON.parse(fs.readFileSync(path.join(fixture.repo, listPath), 'utf8'));
  list['test/page.test.js'] = { why: '界面整包', fix: '线「壳子 · 测试偶发红」第 20 项' };
  const main = commit('chain', {
    'src/app.js': "require('./deep.js');\nmodule.exports = 2;\n",
    'src/deep.js': 'module.exports = 4;\n',
    'desktop/renderer/src/Inner.jsx': 'export const Inner = 1;\n',
    'desktop/renderer/src/Page.jsx': "import { Inner } from './Inner.jsx';\nexport const Page = Inner;\n",
    'test/page.test.js': "const entry = 'desktop/renderer/src/Page.jsx';\nrequire('node:test')('page', () => entry);\n",
    [listPath]: JSON.stringify(list),
  });
  spawnSync('git', ['-C', fixture.repo, 'update-ref', 'refs/remotes/origin/main', main], { env: fixture.env });
  const fail = file => ({ file, test: 'x', error: 'boom' });
  const red = (name, ...files) => fixture.writeOutput(path.join(fixture.base, name), {
    tests: { 'root-tests': { complete: true, failedFiles: files.map(f => fail(fixture.winRoot + f)), unreportedFiles: [] } },
  });

  fixture.candidate = commit('deep', { 'src/deep.js': 'module.exports = 5;\n' });
  const deep = triageOn(fixture, red('out-deep', 'test\\b.test.js'));
  assert.equal(deep.verdict.affectedUnsure, null);
  assert.deepEqual(deep.verdict.blocking, []);
  assert.match(deep.line, /只记 1 份（test\/b\.test\.js — 线「壳子 · 两个系统」第 40 项）/);

  fixture.candidate = commit('app', { 'src/app.js': "require('./deep.js');\nmodule.exports = 3;\n" });
  const app = triageOn(fixture, red('out-app', 'test\\b.test.js'));
  assert.deepEqual(app.verdict.blocking, [{ file: 'test/b.test.js', why: '在名单上但这一轮牵到了它' }]);

  fixture.candidate = commit('inner', { 'desktop/renderer/src/Inner.jsx': 'export const Inner = 2;\n' });
  const inner = triageOn(fixture, red('out-inner', 'test\\page.test.js'));
  assert.deepEqual(inner.verdict.blocking, [{ file: 'test/page.test.js', why: '在名单上但这一轮牵到了它' }]);
});

test('Windows triage stops counting known reds when it cannot tell what is affected', options, t => {
  const fixture = makeTriageFixture(t);
  const winA = fixture.winRoot + 'test\\a.test.js';
  const fail = file => ({ file, test: 'x', error: 'boom' });
  // 工作树有没提交的改动 ⇒ 分不出牵到哪些 ⇒ 名单上也只能挡。
  fs.writeFileSync(path.join(fixture.repo, 'src/util.js'), 'module.exports = 99;\n');
  const output = fixture.writeOutput(path.join(fixture.base, 'out-unsure'), {
    tests: { 'root-tests': { complete: true, failedFiles: [fail(winA)], unreportedFiles: [] } },
  });
  const unsure = triageOn(fixture, output);
  assert.match(unsure.line, /挡交审 1 份（test\/a\.test\.js）/);
  assert.match(unsure.line, /牵到范围分不出/);
  assert.match(unsure.verdict.blocking[0].why, /保守算挡/);
  // 红文件路径里没有 \\repo\\ ⇒ 认不出是哪份，照挡。
  const outputOdd = fixture.writeOutput(path.join(fixture.base, 'out-odd'), {
    tests: { 'root-tests': { complete: true, failedFiles: [{ file: 'D:\\temp\\random.test.js', test: 'x', error: 'y' }], unreportedFiles: [] } },
  });
  fs.writeFileSync(path.join(fixture.repo, 'src/util.js'), 'module.exports = 2;\n');
  spawnSync('git', ['-C', fixture.repo, 'add', '.'], { env: fixture.env });
  spawnSync('git', ['-C', fixture.repo, '-c', 'user.name=F', '-c', 'user.email=f@x.invalid', 'commit', '-qm', 'c3'], { env: fixture.env });
  fixture.candidate = spawnSync('git', ['-C', fixture.repo, 'rev-parse', 'HEAD'], { env: fixture.env, encoding: 'utf8' }).stdout.trim();
  const odd = triageOn(fixture, outputOdd);
  assert.match(odd.line, /挡交审 1 份/);
  assert.match(odd.line, /认不出是哪份/);
});

test('Windows control queue lets short tickets pass long waiters, starves them at most three times, and treats legacy tickets as long', options, t => {
  const base = scratch(t, 'windows-queue-short-');
  const probe = `
import contextlib, importlib.util, io, json, pathlib, sys, time
spec = importlib.util.spec_from_file_location('coord', sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
base = pathlib.Path(sys.argv[2])

class Clock:
    def __init__(self): self.now = 0.0
    def monotonic(self): return self.now
    def sleep(self, n): self.now += n

class Native:
    def __init__(self, live, me_created='9000'):
        self.live = live
        self.me_created = me_created
    def process(self, pid):
        if pid == os.getpid():
            return {'pid': pid, 'active': True, 'created100ns': self.me_created, 'createdAt': 'x'}
        return self.live.get(pid)
    def create_job(self, name):
        return False  # 锁始终被占：只看排队决策，不进锁
    def job_pids(self, name): return [41]
    def powershell_json(self, script): return 'x'

import os as _os
os = _os
out = {}

# 每个场景对队里每张票各判一遍，返回 {票名: ahead}——只量一张票看不出「恰一个赢家」。
def judge(label, tickets, live, jumps=None):
    queue = base / label
    queue.mkdir(parents=True, exist_ok=True)
    for name, _, _ in tickets:
        (queue / name).touch()
    if jumps:
        (queue / 'jumps.json').write_text(json.dumps(jumps), encoding='utf-8')
    native = Native(live)
    verdicts = {}
    for name, created, _ in tickets:
        ticket = queue / name
        verdicts[name] = r.queued_ahead(native, queue, ticket)
    return verdicts

long_live = {'pid': 7, 'active': True, 'created100ns': '100', 'createdAt': 'x'}
mid_live = {'pid': 8, 'active': True, 'created100ns': '200', 'createdAt': 'x'}
s150_live = {'pid': 9, 'active': True, 'created100ns': '150', 'createdAt': 'x'}
s300_live = {'pid': 9, 'active': True, 'created100ns': '300', 'createdAt': 'x'}
live = {7: long_live, 8: mid_live}
L100 = ('00000000000000000100-7', '100', 7)
L200 = ('00000000000000000200-8', '200', 8)
S150 = ('s00000000000000000150-9', '150', 9)
S300 = ('s00000000000000000300-9', '300', 9)

# 场景 1：两个长号在前、短号在后——短号跳两个都跳得动的 ⇒ 它先（唯一赢家）
out['short-behind-two-longs'] = judge('s1', [L100, L200, ('s00000000000000000300-10', '300', 10)], {**live, 10: {'pid': 10, 'active': True, 'created100ns': '300', 'createdAt': 'x'}})
# 场景 2：同形换长号视角——排在两个长号后面的长号谁都跳不动 ⇒ 队首 L100 赢
out['long-behind-two-longs'] = judge('l1', [L100, L200, ('00000000000000000300-10', '300', 10)], {**live, 10: {'pid': 10, 'active': True, 'created100ns': '300', 'createdAt': 'x'}})
# 场景 3：L200 被插满——S 跳得动 L100、跳不动 L200 ⇒ 应 L100 赢（S 没挤到队首；同类 FIFO 不被破坏）
out['short-after-3-jumps'] = judge('s2', [L100, L200, ('s00000000000000000300-10', '300', 10)], {**live, 10: {'pid': 10, 'active': True, 'created100ns': '300', 'createdAt': 'x'}}, jumps={'00000000000000000200-8': 3})
# 场景 4：L200 只被插 2 回——还跳得动 ⇒ 短号赢
out['short-after-2-jumps'] = judge('s3', [L100, L200, ('s00000000000000000300-10', '300', 10)], {**live, 10: {'pid': 10, 'active': True, 'created100ns': '300', 'createdAt': 'x'}}, jumps={'00000000000000000200-8': 2})
# 场景 5：短对短 FIFO——前面的短号照常挡
out['short-behind-short'] = judge('s4', [S150, ('s00000000000000000300-10', '300', 10)], {9: s150_live, 10: {'pid': 10, 'active': True, 'created100ns': '300', 'createdAt': 'x'}})
# 场景 6：长号在前、短号在后——长号该让 ⇒ 短号是唯一赢家
out['long-yields-to-short-behind'] = judge('l2', [('00000000000000000100-7', '100', 7), S300], {7: long_live, 9: s300_live})
# 场景 7：最前面的长号插满、短号在 400：L100 插满是墙，挡自己也挡跳更远 ⇒ L100 赢
out['exhausted-first-long-wins'] = judge('s5', [L100, L200, ('s00000000000000000400-10', '400', 10)], {**live, 10: {'pid': 10, 'active': True, 'created100ns': '400', 'createdAt': 'x'}}, jumps={'00000000000000000100-7': 3})
# 场景 8：A 长没插满、B 长插满 3 回、S 短——只有 A 有资格；B 抢不得在 A 前；S 跳不到 A
out['audit-cell-wall-between'] = judge('l3', [L100, L200, S300], {7: long_live, 8: mid_live, 9: s300_live}, jumps={'00000000000000000200-8': 3})
print(json.dumps(out))
`;
  const result = spawnSync('python3', ['-B', '-I', '-c', probe, coordinator, base], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout.trim());
  // 每个场景：恰一张票 ahead 为 0，且是规则说该轮到的那张。
  const expectWinner = {
    'short-behind-two-longs': 's00000000000000000300-10',
    'long-behind-two-longs': '00000000000000000100-7',
    'short-after-3-jumps': '00000000000000000100-7',
    'short-after-2-jumps': 's00000000000000000300-10',
    'short-behind-short': 's00000000000000000150-9',
    'long-yields-to-short-behind': 's00000000000000000300-9',
    'exhausted-first-long-wins': '00000000000000000100-7',
    'audit-cell-wall-between': '00000000000000000100-7',
  };
  for (const [label, winner] of Object.entries(expectWinner)) {
    const verdicts = out[label];
    assert.ok(verdicts, label + ' missing');
    const zeros = Object.entries(verdicts).filter(([, count]) => count === 0).map(([name]) => name);
    assert.deepEqual(zeros, [winner], label + ': exactly one winner and it is the entitled one; got ' + JSON.stringify(verdicts));
  }
  // 全 verdict 钉死，不只看赢家（评审点名的关系逐格可查）
  assert.deepEqual(out, {
    'short-behind-two-longs': { '00000000000000000100-7': 1, '00000000000000000200-8': 1, 's00000000000000000300-10': 0 },
    'long-behind-two-longs': { '00000000000000000100-7': 0, '00000000000000000200-8': 1, '00000000000000000300-10': 2 },
    'short-after-3-jumps': { '00000000000000000100-7': 0, '00000000000000000200-8': 1, 's00000000000000000300-10': 1 },
    'short-after-2-jumps': { '00000000000000000100-7': 1, '00000000000000000200-8': 1, 's00000000000000000300-10': 0 },
    'short-behind-short': { 's00000000000000000150-9': 0, 's00000000000000000300-10': 1 },
    'long-yields-to-short-behind': { '00000000000000000100-7': 1, 's00000000000000000300-9': 0 },
    'exhausted-first-long-wins': { '00000000000000000100-7': 0, '00000000000000000200-8': 2, 's00000000000000000400-10': 2 },
    'audit-cell-wall-between': { '00000000000000000100-7': 0, '00000000000000000200-8': 1, 's00000000000000000300-9': 1 },
  });
});

test('Windows control queue yields exactly one winner in 400 random formations', options, t => {
  // 随机队形性质探针：枚举的几格碰巧全绿时，随机队形才照得出「两张票同为 0」的双赢家。
  const base = scratch(t, 'windows-queue-property-');
  const probe = `
import importlib.util, json, pathlib, random, sys
spec = importlib.util.spec_from_file_location('coord', sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
base = pathlib.Path(sys.argv[2])

class Native:
    def __init__(self, live): self.live = live
    def process(self, pid): return self.live.get(pid)
    def create_job(self, name): return False
    def job_pids(self, name): return []
    def powershell_json(self, script): return 'x'

random.seed(1252)
failures = []
queue = base / 'q'
queue.mkdir()
for round_no in range(400):
    n_tickets = random.randint(1, 6)
    tickets = []
    live = {}
    for i in range(n_tickets):
        created = (i + 1) * 100
        pid = 1000 + i
        short = random.random() < 0.5
        name = ('s' if short else '') + str(created).zfill(20) + '-' + str(pid)
        tickets.append((created, short, name, pid))
        live[pid] = {'pid': pid, 'active': True, 'created100ns': str(created), 'createdAt': 'x'}
    jumps = {}
    for created, short, name, pid in tickets:
        if not short and random.random() < 0.5:
            jumps[name] = random.randint(0, 4)
    for entry in list(queue.iterdir()):
        entry.unlink()
    for created, short, name, pid in tickets:
        (queue / name).touch()
    ledger = queue / 'jumps.json'
    if ledger.exists(): ledger.unlink()
    if jumps:
        ledger.write_text(json.dumps(jumps), encoding='utf-8')
    native = Native(live)
    counts = {}
    for created, short, name, pid in tickets:
        class T: pass
        probe_ticket = T()
        probe_ticket.name = name
        counts[name] = r.queued_ahead(native, queue, probe_ticket)
    zeros = [name for name, count in counts.items() if count == 0]
    if len(zeros) != 1:
        failures.append({'round': round_no, 'counts': counts})
        if len(failures) >= 3:
            break
print(json.dumps({'checked': round_no + 1 if not failures else round_no, 'failures': failures, 'ok': not failures}))
`;
  const result = spawnSync('python3', ['-B', '-I', '-c', probe, coordinator, base], { encoding: 'utf8', timeout: 60000 });
  assert.equal(result.status, 0, result.stderr);
  const outcome = JSON.parse(result.stdout.trim());
  assert.equal(outcome.ok, true, 'formations with zero or multiple winners: ' + JSON.stringify(outcome.failures));
  assert.equal(outcome.checked, 400);
});

test('Windows control queue records one jump per long waiter when a short ticket takes the lock', options, t => {
  const base = scratch(t, 'windows-queue-jumps-');
  const probe = `
import importlib.util, json, os, pathlib, sys, time
spec = importlib.util.spec_from_file_location('coord', sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
base = pathlib.Path(sys.argv[2])

class Native:
    def __init__(self):
        self.created = 0
    def process(self, pid):
        if pid == os.getpid():
            return {'pid': pid, 'active': True, 'created100ns': '300', 'createdAt': 'x'}
        rows = {7: '100', 8: '200', 9: '150'}
        return {'pid': pid, 'active': True, 'created100ns': rows.get(pid, '1'), 'createdAt': 'x'} if pid in rows else None
    def create_job(self, name):
        self.created += 1
        return True
    def job_pids(self, name): return []
    def powershell_json(self, script): return 'x'

queue = base / 'control-queue'
queue.mkdir()
for name in ['00000000000000000100-7', '00000000000000000200-8']:
    (queue / name).touch()

# 造一个 created=300 的短号：claim_control 里短号名带 s 前缀
native = Native()
result = r.claim_control(native, time.monotonic() + 5, queue, short=True)
jumps = json.loads((queue / 'jumps.json').read_text(encoding='utf-8'))
left = sorted(entry.name for entry in queue.iterdir())
print(json.dumps({'result': result, 'jumps': jumps, 'left': left}))
`;
  const result = spawnSync('python3', ['-B', '-I', '-c', probe, coordinator, base], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  const outcome = JSON.parse(result.stdout.trim());
  assert.equal(outcome.result, 'Global\\mousecrew-windows-control');
  assert.equal(outcome.jumps['00000000000000000100-7'], 1, '前面的长号各被插一回');
  assert.equal(outcome.jumps['00000000000000000200-8'], 1);
  assert.equal(outcome.jumps['s00000000000000000150-9'], undefined, '短号不计入被插');
  assert.ok(!outcome.left.some(name => name.endsWith('-300') || name.startsWith('s00000000000000000300')), '自己的号走的时候一定要删掉');
});

test('Windows exec rejects non .ps1/.py scripts before any SSH', options, t => {
  const directory = scratch(t, 'windows-exec-suffix-');
  const script = path.join(directory, 'probe.sh');
  fs.writeFileSync(script, 'echo hi\n');
  const result = spawnSync('python3', ['-B', '-I', path.join(scripts, 'local-mac.py'), 'exec',
    '--host', 'example.invalid', '--user', 'test', '--key', path.join(directory, 'key'), '--directory', 'D:\\mousecrew-test\\runner',
    '--node', 'x', '--script', script, '--limit-seconds', '60', '--output', path.join(directory, 'out')], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /only accepts \.ps1 and \.py/);
  assert.ok(!fs.existsSync(path.join(directory, 'out')), 'nothing was fetched or uploaded');
});

test('Windows exec coordinator runs the script inside one job and collects the tree at the limit', runOptions, t => {
  const base = scratch(t, 'windows-exec-run-');
  const probe = `
import importlib.util, io, json, os, pathlib, sys, time
spec = importlib.util.spec_from_file_location('coord', sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
base = pathlib.Path(sys.argv[2])
root = base / 'lane' / 'runs' / 'exec1'
(root / 'windows-check-results' / 'control').mkdir(parents=True)
(root / 'root-acl.json').write_text('{}', encoding='utf-8')
(root / 'exec-script').mkdir()
(root / 'exec-script' / 'probe.py').write_text('print(42)', encoding='utf-8')

commands = []
class Native:
    def process(self, pid):
        if pid == os.getpid(): return {'pid': pid, 'active': True, 'created100ns': '1', 'createdAt': 'x'}
        return None
    def root_facts(self, path, directory): return (True, [])
    def job_pids(self, name): return []
    def stop_children(self, name): return {'remainingChildren': 0}
    def drop_backup_privileges(self): return {'own': {}, 'child': {}, 'childPid': 1, 'notAssigned': False, 'failure': None}
    def powershell_json(self, script): return []
    powershell = 'powershell.exe'
    def run_command(self, name, command, cwd, environment, seconds, logs, stop_file=None):
        commands.append({'name': name, 'command': command, 'seconds': seconds, 'cwd': str(cwd), 'stopFile': str(stop_file) if stop_file else None,
                         'resultDir': environment.get('MOUSECREW_EXEC_RESULT_DIR')})
        return {'exitCode': None, 'timedOut': True, 'seconds': seconds, 'remainingChildren': 0}

class Module:
    TEST_DIRECTORY = str(base)
    WindowsNative = Native
    def utc_now(): return 'now'

r.load_native = lambda: Module
r.validate_request = lambda request, test_directory: (root, root.parent.parent)
r.claim_control = lambda native, deadline, queue, short=False: 'control'

def acquire(native, module, request, root, directory, deadline):
    lock = directory / 'run.lock'
    identity = {'runId': request['runId']}
    r.save(root / 'lock-owner.json', identity)
    os.link(root / 'lock-owner.json', lock)
    return lock, identity
r.acquire = acquire

directory = base / 'lane'
directory.mkdir(exist_ok=True)
request = {'runId': 'exec1', 'root': str(root), 'directory': str(directory), 'node': 'node.exe', 'lane': '', 'files': [], 'mirror': None,
           'waitSeconds': 0, 'exec': True, 'scriptFile': 'exec-script\\probe.py', 'limitSeconds': 3}
code = r.exec_run(request)
control = root / 'windows-check-results' / 'control'
receipt = json.loads((control / 'exec-output.json').read_text(encoding='utf-8'))
plan = json.loads((control / 'plan.json').read_text(encoding='utf-8'))
summary = json.loads((root / 'windows-check-results' / 'summary' / 'run-summary.json').read_text(encoding='utf-8'))
print(json.dumps({'code': code, 'receipt': receipt, 'commands': commands, 'plan': plan, 'summary': summary,
                  'locked': (directory / 'run.lock').exists(),
                  'left': sorted(p.name for p in root.iterdir())}))
`;
  const result = spawnSync('python3', ['-B', '-I', '-c', probe, coordinator, base], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  const outcome = JSON.parse(result.stdout.trim());
  assert.equal(outcome.code, 0);
  assert.equal(outcome.commands.length, 1);
  const call = outcome.commands[0];
  assert.equal(call.name, 'Global\\mousecrew-windows-exec1-exec');
  assert.equal(call.seconds, 3, 'limit-seconds 直接是收树时限');
  assert.ok(call.stopFile.endsWith('stop-request.json'), '停文件挂上');
  assert.ok(call.resultDir.endsWith('exec-output'), '脚本从环境变量拿到自己的结果目录');
  assert.equal(call.command[1], '-B', '.py 走协调器自己的 python');
  assert.equal(outcome.receipt.exitCode, null, 'receipt 原样带 run_command 的结果');
  assert.equal(outcome.receipt.timedOut, true, '到点照实记成到点（整棵收掉是 run_command 原有的、整轮同一条路）');
  assert.equal(outcome.summary[0].ok, false, '到点的那一行算没过');
  assert.deepEqual(outcome.plan.phases, [{ phase: 'exec', seconds: 3 }], 'plan.json 带 exec 段，fetch/stop 数得到 Job');
  assert.equal(outcome.summary[0].phase, 'exec');
  assert.equal(outcome.locked, false, '锁放掉');
  assert.ok(!outcome.left.includes('exec-script'), '收尾把脚本目录清掉，只留下取回用的');
});

test('Windows exec with a candidate checks the bundled commit out under the run root and hands the script its path', runOptions, t => {
  const base = scratch(t, 'windows-exec-candidate-');
  const probe = `
import importlib.util, json, os, pathlib, subprocess, sys
spec = importlib.util.spec_from_file_location('coord', sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
base = pathlib.Path(sys.argv[2])
git_env = {**os.environ, 'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_AUTHOR_NAME': 't', 'GIT_AUTHOR_EMAIL': 't@example.invalid',
           'GIT_COMMITTER_NAME': 't', 'GIT_COMMITTER_EMAIL': 't@example.invalid'}
def git(*args):
    return subprocess.run(['git', *args], env=git_env, check=True, capture_output=True, text=True).stdout.strip()
source = base / 'source'
git('init', '--quiet', str(source))
(source / 'marker.txt').write_text('candidate', encoding='utf-8')
git('-C', str(source), 'add', 'marker.txt')
git('-C', str(source), 'commit', '--quiet', '-m', 'candidate')
commit = git('-C', str(source), 'rev-parse', 'HEAD')
reference = 'refs/windows-check/exec1'
git('-C', str(source), 'update-ref', reference, commit)

seen = []
class Native:
    def process(self, pid):
        if pid == os.getpid(): return {'pid': pid, 'active': True, 'created100ns': '1', 'createdAt': 'x'}
        return None
    def root_facts(self, path, directory): return (True, [])
    def job_pids(self, name): return []
    def stop_children(self, name): return {'remainingChildren': 0}
    def drop_backup_privileges(self): return {'own': {}, 'child': {}, 'childPid': 1, 'notAssigned': False, 'failure': None}
    def powershell_json(self, script): return []
    powershell = 'powershell.exe'
    def run_command(self, name, command, cwd, environment, seconds, logs, stop_file=None):
        repo = environment.get('MOUSECREW_EXEC_REPO')
        row = {'repo': repo, 'repoDirExists': (root / 'repo').exists()}
        if repo:
            row['head'] = git('-C', repo, 'rev-parse', 'HEAD')
            row['marker'] = (pathlib.Path(repo) / 'marker.txt').read_text(encoding='utf-8')
            row['status'] = git('-C', repo, 'status', '--porcelain')
        seen.append(row)
        return {'exitCode': 0, 'timedOut': False, 'seconds': 1, 'remainingChildren': 0}

class Module:
    TEST_DIRECTORY = str(base)
    WindowsNative = Native
    def utc_now(): return 'now'

def acquire(native, module, request, root, directory, deadline):
    lock = directory / 'run.lock'
    identity = {'runId': request['runId']}
    r.save(root / 'lock-owner.json', identity)
    os.link(root / 'lock-owner.json', lock)
    return lock, identity

r.load_native = lambda: Module
r.claim_control = lambda native, deadline, queue, short=False: 'control'
r.acquire = acquire
outcome = {}
for label, extra in [('plain', {}), ('candidate', {'commit': commit, 'reference': reference}), ('wrong', {'commit': '0' * 40, 'reference': reference})]:
    directory = base / label
    root = directory / 'runs' / 'exec1'
    (root / 'windows-check-results' / 'control').mkdir(parents=True)
    (root / 'root-acl.json').write_text('{}', encoding='utf-8')
    (root / 'exec-script').mkdir()
    (root / 'exec-script' / 'probe.py').write_text('print(42)', encoding='utf-8')
    if extra:
        git('-C', str(source), 'bundle', 'create', str(root / 'candidate.bundle'), reference)
    r.validate_request = lambda request, test_directory, root=root: (root, root.parent.parent)
    request = {'runId': 'exec1', 'root': str(root), 'directory': str(directory), 'node': 'node.exe', 'lane': '', 'files': [], 'mirror': None,
               'waitSeconds': 0, 'exec': True, 'scriptFile': 'exec-script\\\\probe.py', 'limitSeconds': 30, **extra}
    seen.clear()
    try:
        code, error = r.exec_run(request), None
    except Exception as failure:
        code, error = None, type(failure).__name__
    control = root / 'windows-check-results' / 'control'
    outcome[label] = {'code': code, 'error': error, 'seen': list(seen),
                      'request': json.loads((control / 'exec-request.json').read_text(encoding='utf-8')),
                      'errorFile': (control / 'error.json').exists(), 'locked': (directory / 'run.lock').exists(),
                      'left': sorted(p.name for p in root.iterdir())}
outcome['root'] = {label: str(base / label / 'runs' / 'exec1') for label in ['candidate']}
outcome['commit'] = commit
print(json.dumps(outcome))
`;
  const result = spawnSync('python3', ['-B', '-I', '-c', probe, coordinator, base], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  const outcome = JSON.parse(result.stdout.trim());
  const [run] = outcome.candidate.seen;
  assert.equal(outcome.candidate.code, 0);
  assert.equal(run.repo, path.join(outcome.root.candidate, 'repo'), '脚本从环境变量拿到运行根下那份检出');
  assert.equal(run.head, outcome.commit, '检出的正是交过去的那个提交');
  assert.equal(run.marker, 'candidate');
  assert.equal(run.status, '', '检出是干净的');
  assert.equal(outcome.candidate.request.commit, outcome.commit, 'exec-request.json 记下这次带的是哪个提交');
  assert.ok(!outcome.candidate.left.includes('repo') && !outcome.candidate.left.includes('candidate.bundle'), '收尾连检出和 bundle 一起清掉');
  assert.equal(outcome.wrong.error, 'CalledProcessError', '要的提交不在 bundle 里就停在检出那一步');
  assert.deepEqual(outcome.wrong.seen, [], '检不出候选，脚本一次都不起');
  assert.ok(outcome.wrong.errorFile, '错记进 error.json');
  assert.equal(outcome.wrong.locked, false, '锁照放');
  assert.deepEqual(outcome.plain.seen, [{ repo: null, repoDirExists: false }], '不带候选的 exec 照旧：不克隆、不给 MOUSECREW_EXEC_REPO');
  assert.equal(outcome.plain.request.commit, null);
});

test('Mac exec --with-candidate sends the commit as a verified bundle; the bootstrap refuses a bundle whose digest does not match', options, t => {
  const directory = scratch(t, 'windows-exec-bundle-mac-');
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: os.devnull, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
  const git = (...args) => {
    const result = spawnSync('git', args, { env: gitEnv, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const repo = path.join(directory, 'repo');
  git('init', '--quiet', repo);
  fs.writeFileSync(path.join(repo, 'marker.txt'), 'candidate');
  git('-C', repo, 'add', 'marker.txt');
  git('-C', repo, 'commit', '--quiet', '-m', 'candidate');
  const commit = git('-C', repo, 'rev-parse', 'HEAD');
  const bin = path.join(directory, 'bin');
  const calls = path.join(directory, 'ssh-calls.jsonl');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/usr/bin/env python3
import base64,io,json,os,sys,zipfile
data=sys.stdin.buffer.read()
with open(os.environ['FAKE_SSH_CALLS'],'a') as f:f.write(json.dumps({'command':sys.argv[-1],'stdin':data.decode('utf-8')})+'\\n')
if data:
 print('fake Windows exec complete')
else:
 buffer=io.BytesIO()
 with zipfile.ZipFile(buffer,'w') as z:z.writestr('summary/run-summary.json','{"phases":[]}')
 print(base64.b64encode(buffer.getvalue()).decode(),end='')
`, { mode: 0o755 });
  const script = path.join(directory, 'probe.py');
  fs.writeFileSync(script, 'print(1)\n');
  let round = 0;
  const invoke = (action, extra) => {
    fs.rmSync(calls, { force: true });
    return spawnSync('python3', ['-I', path.join(scripts, 'local-mac.py'), action, '--host', 'example.invalid', '--user', 'test',
      '--key', path.join(directory, 'key'), '--directory', 'D:\\mousecrew-test\\runner', '--output', path.join(directory, 'results-' + (round += 1)),
      '--node', 'x', '--repo', repo, ...extra], {
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, FAKE_SSH_CALLS: calls }, encoding: 'utf8', timeout: 15000,
    });
  };
  const execCall = extra => {
    const result = invoke('exec', ['--script', script, '--limit-seconds', '60', ...extra]);
    assert.equal(result.status, 0, result.stderr);
    const [call] = fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    return call;
  };
  const plain = JSON.parse(execCall([]).stdin);
  for (const name of ['commit', 'reference', 'bundle', 'bundleSha256']) assert.equal(plain[name], undefined, `不带 --with-candidate 不送 ${name}`);

  const call = execCall(['--with-candidate', '--commit', 'HEAD']);
  const payload = JSON.parse(call.stdin);
  assert.equal(payload.commit, commit, '--commit 解成完整提交号');
  assert.equal(payload.reference, `refs/windows-check/${payload.runId}`);
  const content = Buffer.from(payload.bundle, 'base64');
  assert.equal(payload.bundleSha256, require('node:crypto').createHash('sha256').update(content).digest('hex'));
  assert.equal(git('-C', repo, 'for-each-ref', 'refs/windows-check/'), '', '本机临时引用用完就删');

  const bootstrap = Buffer.from(call.command.match(/b64decode\('([A-Za-z0-9+/=]+)'\)/)[1], 'base64').toString('utf8');
  const fakeNative = `TEST_DIRECTORY = 'unused'
def check_work_root(root, directory, exists, reparses): pass
class WindowsNative:
    def root_facts(self, root, directory): return (False, [])
    def create_job(self, name): return True
    def prepare_root(self, root, directory):
        import os
        os.makedirs(root)
`;
  const fakeCoordinator = 'import json,sys\nprint(json.dumps(json.load(open(sys.argv[-1], encoding="utf-8"))))\n';
  const boot = (label, change) => {
    const root = path.join(directory, `boot-${label}`, 'runs', payload.runId);
    const body = { ...payload, root, sources: { 'local-native.py': fakeNative, 'local-windows.py': fakeCoordinator }, ...change };
    const result = spawnSync('python3', ['-B', '-I', '-c', bootstrap], { input: JSON.stringify(body), encoding: 'utf8', timeout: 15000 });
    return { result, root };
  };
  const good = boot('good', {});
  assert.equal(good.result.status, 0, good.result.stderr);
  const request = JSON.parse(good.result.stdout.trim());
  assert.equal(request.commit, commit, '那台的 request.json 带上提交号');
  assert.equal(request.reference, payload.reference);
  assert.equal(git('bundle', 'list-heads', path.join(good.root, 'candidate.bundle')), `${commit} ${payload.reference}`, '落到运行根的 bundle 就是这个提交');

  const bad = boot('bad', { bundleSha256: '0'.repeat(64) });
  assert.notEqual(bad.result.status, 0);
  assert.match(bad.result.stderr, /Bundle transfer integrity mismatch/);
  assert.ok(!fs.existsSync(path.join(bad.root, 'request.json')), '摘要对不上就不往下交给协调器');
  for (const [action, extra, message] of [
    ['exec', ['--script', script, '--limit-seconds', '60', '--commit', 'HEAD'], /exec only sends --commit together with --with-candidate/],
    ['run', ['--with-candidate'], /--with-candidate is exec-only/],
  ]) {
    const refused = invoke(action, extra);
    assert.equal(refused.status, 2, `${action} ${extra.join(' ')} 当场拒，不悄悄当没给`);
    assert.match(refused.stderr, message);
    assert.equal(fs.existsSync(calls), false, '拒在连那台之前');
  }
});

test('Windows exec stray scan treats an empty process table answer as no strays, not an error', runOptions, t => {
  // Windows 上实测：查不到进程时 PowerShell 输出空串，powershell_json 抛 JSONDecodeError，
  // 扫描整段被记成 strayScanError、「没有进程还拿着」这件事永远报不出来。
  const base = scratch(t, 'windows-exec-stray-empty-');
  const probe = `
import importlib.util, json, os, pathlib, sys
spec = importlib.util.spec_from_file_location('coord', sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
base = pathlib.Path(sys.argv[2])
class Native:
    powershell = 'powershell.exe'
    def process(self, pid):
        return {'pid': pid, 'active': True, 'created100ns': '1', 'createdAt': 'x'} if pid == 777 else None
out = {}
scripts = []
class EmptyAnswer(Native):
    def powershell_json(self, script):
        scripts.append(script)
        return []
out['emptyScan'] = r.stray_processes(EmptyAnswer(), base, set())
class CorruptAnswer(Native):
    def powershell_json(self, script): raise json.JSONDecodeError('Expecting value', '', 0)
try:
    r.stray_processes(CorruptAnswer(), base, set())
    out['corruptScan'] = 'no-error'
except RuntimeError as error:
    out['corruptScan'] = str(error)
class OneAnswer(Native):
    def powershell_json(self, script): return [{'ProcessId': 777, 'CommandLine': 'x ' + str(base) + ' y'}]
out['one'] = r.stray_processes(OneAnswer(), base, set())
out['queryWraps'] = "@(" in scripts[0] and "if($rows.Count -eq 0){'[]'}" in scripts[0]
print(json.dumps(out))
`;
  const result = spawnSync('python3', ['-B', '-I', '-c', probe, coordinator, base], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  const outcome = JSON.parse(result.stdout.trim());
  assert.deepEqual(outcome.emptyScan, [], 'an empty process table means no strays');
  assert.match(outcome.corruptScan, /unreadable output/, 'an answer that cannot be read is not mistaken for empty');
  assert.deepEqual(outcome.one, [{ pid: 777, cmd: 'x ' + base + ' y' }], 'a live process below the run root is reported');
  assert.equal(outcome.queryWraps, true, 'the query serializes an empty table as JSON instead of printing nothing');
});

test('Windows exec coordinator queues as a short job only at or under 300 seconds', runOptions, t => {
  const base = scratch(t, 'windows-exec-short-');
  const probe = `
import importlib.util, json, os, pathlib, sys, time
spec = importlib.util.spec_from_file_location('coord', sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
base = pathlib.Path(sys.argv[2])

claims = []
class Native:
    def process(self, pid): return {'pid': pid, 'active': True, 'created100ns': '1', 'createdAt': 'x'}
    def root_facts(self, path, directory): return (True, [])
    def job_pids(self, name): return []
    def stop_children(self, name): return {'remainingChildren': 0}
    def drop_backup_privileges(self): return {'failure': None}
    def powershell_json(self, script): return []
    powershell = 'powershell.exe'
    def run_command(self, *a, **k): return {'exitCode': 0, 'timedOut': False, 'seconds': 1, 'remainingChildren': 0}
class Module:
    TEST_DIRECTORY = str(base)
    WindowsNative = Native
    def utc_now(): return 'now'
r.load_native = lambda: Module
def validate(request, test_directory):
    return pathlib.Path(request['root']), pathlib.Path(request['directory'])
r.validate_request = validate
def claim(native, deadline, queue, short=False):
    claims.append(short)
    return 'control'
r.claim_control = claim
def acquire(native, module, request, root, directory, deadline):
    lock = directory / 'run.lock'
    if lock.exists(): lock.unlink()
    identity = {'runId': request['runId']}
    r.save(root / 'lock-owner.json', identity)
    os.link(root / 'lock-owner.json', lock)
    return lock, identity
r.acquire = acquire

out = {}
for label, limit in [('short300', 300), ('short299', 299), ('long301', 301)]:
    root = base / label / 'lane' / 'runs' / 'exec1'
    (root / 'windows-check-results' / 'control').mkdir(parents=True)
    (root / 'root-acl.json').write_text('{}', encoding='utf-8')
    (root / 'probe.py').write_text('print(1)', encoding='utf-8')
    directory = root.parent.parent
    request = {'runId': 'exec1', 'root': str(root), 'directory': str(directory), 'node': 'n', 'lane': '', 'files': [], 'mirror': None,
               'waitSeconds': 0, 'exec': True, 'scriptFile': 'probe.py', 'limitSeconds': limit}
    claims.clear()
    code = r.exec_run(request)
    out[label] = {'short': claims[0], 'code': code}
print(json.dumps(out))
`;
  const result = spawnSync('python3', ['-B', '-I', '-c', probe, coordinator, base], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), {
    short300: { short: true, code: 0 }, short299: { short: true, code: 0 }, long301: { short: false, code: 0 },
  });
});

test('Windows stop before the phase job waits for outcome, job appearance, or deadline — never releases early', runOptions, t => {
  // C-007：worker 还没建出段 Job 就叫停，协调器 ⛔ 自定短时限；等到三样之一才往下走，
  // 之前删根放锁就是把还活着的 worker 留在删掉的根里。虚拟时钟钉四个场景。
  const base = scratch(t, 'windows-stop-before-job-');
  const probe = `
import contextlib, importlib.util, io, json, pathlib, sys
from unittest.mock import patch
base = pathlib.Path(sys.argv[2])
spec = importlib.util.spec_from_file_location('coord', sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
out = {}
# 每个场景：worker_write_at=worker 几虚拟秒写结果(None=不写), job_appears_at=段 Job 几秒出现(None=不出现)
for label, worker_write_at, job_appears_at in [('w70', 70, None), ('job50', None, 50), ('timeout', None, None), ('early20', 20, None)]:
    root = base / label
    control = root / 'windows-check-results/control'
    control.mkdir(parents=True)
    class Clock:
        def __init__(self): self.now = 0.0
        def monotonic(self): return self.now
        def sleep(self, n): self.now += n
    clock = Clock()
    class Native:
        def __init__(self):
            self.job_created_at = None
            self.terminated_at = None
            self.terminate_by_name = 0
        def identity(self): return {'sshName': 'fake', 'consoleSession': 1}
        @contextlib.contextmanager
        def task(self, *args):
            (control / 'stop-request.json').write_text('{}')
            yield {'name': 'fake'}
        def job_open(self, name, access=4):
            if worker_write_at is not None and self.terminated_at is None and clock.now >= worker_write_at:
                if not (control / 'renderer-tests-worker.json').exists():
                    (control / 'renderer-tests-worker.json').write_text(json.dumps({'exitCode': 124, 'stopped': True, 'seconds': 1}))
            if job_appears_at is not None and clock.now >= job_appears_at:
                if self.job_created_at is None: self.job_created_at = clock.now
                return 'phase-job'
            return None
        def job_measure(self, h):
            return [{'pid': 888, 'created100ns': '100', 'cmd': 'fake worker'}] if self.terminated_at is None else []
        def job_terminate(self, h): self.terminated_at = clock.now
        def job_close(self, h): pass
        def job_pids(self, name, terminate=False):
            if terminate: self.terminate_by_name += 1
            return []
    native = Native()
    exc = None
    end_time = None
    with patch.object(r, 'time', clock):
        try:
            r.phase_run(native, {'runId': 'probe'}, root, {'phase': 'renderer-tests', 'seconds': 3000}, type('G', (), {'poll': lambda self: None})())
        except r.StopRequested:
            exc = 'StopRequested'
        except RuntimeError as e:
            exc = 'RuntimeError: ' + str(e)
        end_time = clock.now
    worker_file = control / 'renderer-tests-worker.json'
    worker = json.loads(worker_file.read_text()) if worker_file.exists() else None
    mfile = control / 'renderer-tests-job-final.json'
    measurement = json.loads(mfile.read_text()) if mfile.exists() else None
    out[label] = {
        'exc': exc, 'end': round(end_time, 2),
        'workerExists': worker is not None, 'error': (worker or {}).get('error'), 'exitCode': (worker or {}).get('exitCode'), 'stopped': (worker or {}).get('stopped'),
        'acquired': (measurement or {}).get('acquired'), 'firstCount': (measurement or {}).get('firstCount'), 'finalCount': (measurement or {}).get('finalCount'),
        'jobTerminatedAt': round(native.terminated_at, 2) if native.terminated_at is not None else None,
        'terminateByName': native.terminate_by_name,
    }
print(json.dumps(out))
`;
  const result = spawnSync('python3', ['-B', '-I', '-c', probe, coordinator, base], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout.trim());
  // worker 70 秒才写结果：等到它写完才收尾（⛔ 30 秒就放），真 receipt 原样用
  assert.ok(out.w70.end >= 70, `must not finish before the worker outcome arrives, finished at ${out.w70.end}`);
  assert.equal(out.w70.exc, 'StopRequested');
  assert.equal(out.w70.exitCode, 124, 'real receipt used as-is');
  assert.equal(out.w70.error, null, 'no fabricated error over a real receipt');
  assert.equal(out.w70.acquired, false, 'no job ever appeared — measured nothing');
  // 段 Job 50 秒出现：拿住、整段收掉、量两次非零→0，不再等结果
  assert.equal(out.job50.exc, 'StopRequested');
  assert.ok(out.job50.end < 70, `once the job is terminated there is nothing to wait for, finished at ${out.job50.end}`);
  assert.ok(out.job50.jobTerminatedAt >= 50, 'the late job was terminated after it appeared');
  assert.equal(out.job50.firstCount, 1, 'first measurement saw the worker');
  assert.equal(out.job50.finalCount, 0, 'final measurement saw it dead');
  assert.match(out.job50.error, /terminated with it/, 'worker.json says the worker died with the job');
  // 三样都没等到：到外层时限走报错路
  assert.match(out.timeout.exc, /outer cleanup deadline/);
  assert.ok(out.timeout.end >= 3000, `the outer deadline is the only clock that ends the wait, finished at ${out.timeout.end}`);
  assert.ok(out.timeout.terminateByName > 0, 'the job is terminated by name on the way out');
  assert.equal(out.timeout.workerExists, false, 'no receipt is fabricated on the error path');
  // 正对照：20 秒就写结果的照旧照常收尾
  assert.equal(out.early20.exc, 'StopRequested');
  assert.ok(out.early20.end < 30, `an early receipt ends the wait quickly, finished at ${out.early20.end}`);
  assert.equal(out.early20.exitCode, 124);
});

test('Windows queue treats a corrupt jumps.json as broken, not as an empty ledger', options, t => {
  // 坏账当空 ⇒ 插满 3 回的长号计数清零、防饿死失效；读坏就抛，让在场的人知道。
  const base = scratch(t, 'windows-queue-corrupt-');
  const probe = `
import importlib.util, json, pathlib, sys
spec = importlib.util.spec_from_file_location('coord', sys.argv[1])
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)
base = pathlib.Path(sys.argv[2])
queue = base / 'control-queue'
queue.mkdir()
out = {}
(queue / 'jumps.json').write_text('{"00000000000000000100-7": 3', encoding='utf-8')
try:
    r.read_jumps(queue)
    out['corrupt'] = 'no-error'
except json.JSONDecodeError:
    out['corrupt'] = 'raised'
(queue / 'jumps.json').unlink()
out['missing'] = r.read_jumps(queue)
print(json.dumps(out))
`;
  const result = spawnSync('python3', ['-B', '-I', '-c', probe, coordinator, base], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), { corrupt: 'raised', missing: {} });
});

test('Windows triage runs locally without SSH connection parameters', options, t => {
  // 合同【要交的】5：triage 对已取回的结果补分诊，本地操作 ⛔ 强要 --host/--user/--key/--directory。
  const base = scratch(t, 'windows-triage-cli-');
  const output = path.join(base, 'out');
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, 'triage.json'), '{}');
  const result = spawnSync('python3', ['-B', '-I', path.join(scripts, 'local-mac.py'), 'triage',
    '--output', output, '--repo', repoRoot, '--commit', 'HEAD'], { encoding: 'utf8', timeout: 30000 });
  assert.notEqual(result.status, 2, 'argparse must not demand ssh parameters: ' + result.stderr.slice(0, 300));
});

test('Windows exec rejects script names that collide with the runner layout before any SSH', options, t => {
  // B4：脚本落进 exec-script/ 之前，同名会盖掉协调器/local-native/request.json；派生名也拦。
  const directory = scratch(t, 'windows-exec-names-');
  for (const [label, name, expect] of [
    ['coordinator', 'local-windows.py', false],
    ['native', 'local-native.py', false],
    ['trailing-dot', 'probe.py.', false],
    ['drive-relative', 'C:probe.py', false],
    ['drive-absolute', 'C:\\probe.py', false],
    ['request-renamed', 'renamed-request.ps1', true],
    ['leading-dot', '.hidden.ps1', false],
    ['ordinary', 'probe.ps1', true],
  ]) {
    fs.writeFileSync(path.join(directory, name), 'echo hi\n');
    const result = spawnSync('python3', ['-B', '-I', path.join(scripts, 'local-mac.py'), 'exec',
      '--host', 'example.invalid', '--user', 'test', '--key', path.join(directory, 'key'), '--directory', 'D:\\mousecrew-test\\runner',
      '--node', 'x', '--script', path.join(directory, name), '--limit-seconds', '60', '--output', path.join(directory, label + '-out')], { encoding: 'utf8', timeout: 15000 });
    if (expect) {
      // 普通名字过守门、死在连不上主机（说明守门没拦）
      assert.equal(/collide with the runner layout/.test(result.stderr), false, label + ' must pass the gate');
    } else {
      assert.equal(result.status, 1);
      assert.match(result.stderr, /collide with the runner layout/, label + ' must be rejected at the gate');
      assert.ok(!fs.existsSync(path.join(directory, label + '-out')), label + ': nothing uploaded');
    }
  }
});

test('Windows dependency cache key follows what the two install phases run, not per-run paths or time limits', options, t => {
  const base = scratch(t, 'windows-dep-key-');
  const copy = (name, edit) => {
    const root = path.join(base, name);
    fs.cpSync(scripts, path.join(root, 'scripts/windows-check'), { recursive: true });
    for (const directory of ['test', 'desktop/renderer/test']) fs.mkdirSync(path.join(root, directory), { recursive: true });
    for (const lock of ['package-lock.json', 'desktop/package-lock.json']) fs.writeFileSync(path.join(root, lock), '{"lockfileVersion":3}');
    if (edit) edit(root);
    return root;
  };
  const replace = (file, from, to) => root => {
    const target = path.join(root, 'scripts/windows-check', file);
    const text = fs.readFileSync(target, 'utf8');
    assert.equal(text.split(from).length, 2, `${file} should hold ${from} exactly once`);
    fs.writeFileSync(target, text.replace(from, to));
  };
  const plan = (root, lane = 'backend') => {
    const result = spawnSync(process.execPath, [path.join(root, 'scripts/windows-check/run.cjs'), '--plan'],
      { cwd: root, env: { PATH: process.env.PATH, WINDOWS_CHECK_LANE: lane }, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    return { root, phases: JSON.parse(result.stdout).phases };
  };
  const plans = {
    a: plan(copy('a')),
    b: plan(copy('b')),
    full: plan(copy('full'), 'full'),
    script: plan(copy('script', root => fs.appendFileSync(path.join(root, 'scripts/windows-check/install-desktop.cjs'), '\n// changed\n'))),
    command: plan(copy('command', replace('plan.cjs', "args: [npm, 'ci']", "args: [npm, 'install']"))),
    budget: plan(copy('budget', replace('plan.cjs', 'perFile: 5 }', 'perFile: 6 }'))),
    limit: plan(copy('limit', replace('plan.cjs', 'seconds: 900 }', 'seconds: 901 }'))),
    lock: plan(copy('lock', root => fs.writeFileSync(path.join(root, 'desktop/package-lock.json'), '{"lockfileVersion":3,"changed":1}'))),
  };
  const nodeDirectory = path.dirname(process.execPath);
  const moved = path.join(base, 'other-node');
  const move = value => value.startsWith(nodeDirectory + path.sep) ? moved + value.slice(nodeDirectory.length) : value;
  plans.moved = { ...plans.a, node: path.join(moved, path.basename(process.execPath)),
    phases: plans.a.phases.map(phase => ({ ...phase, command: move(phase.command), args: phase.args.map(move) })) };
  const stray = path.join(base, 'elsewhere', 'stray.cjs');
  plans.outside = { ...plans.a, phases: plans.a.phases.map(phase => phase.phase === 'install-desktop' ? { ...phase, args: [...phase.args, stray] } : phase) };
  fs.writeFileSync(path.join(base, 'plans.json'), JSON.stringify(plans));
  const result = windowsRun(`from pathlib import Path
plans=json.loads(Path(sys.argv[2]).read_text())
def key(item,version='v22.19.0'):return r.dependency_digest(Path(item['root']),item.get('node',sys.argv[3]),version,item['phases'])
keys={name:key(item) for name,item in plans.items() if name!='outside'}
keys['version']=key(plans['a'],'v22.20.0')
try:keys['outside']=key(plans['outside'])
except RuntimeError as error:keys['outside']='error: '+str(error)
print(json.dumps(keys))`, [path.join(base, 'plans.json'), process.execPath], base);
  assert.equal(result.status, 0, result.stderr);
  const keys = JSON.parse(result.stdout);
  assert.equal(keys.b, keys.a, 'two runs of the same commit in different work roots must share one cache cell');
  assert.equal(keys.full, keys.a, 'backend and full lanes install the same way');
  assert.equal(keys.moved, keys.a, 'the same Node version in another directory must share one cache cell');
  assert.equal(keys.budget, keys.a, 'a test budget change must not reinstall');
  assert.equal(keys.limit, keys.a, 'an install time limit change must not reinstall');
  assert.notEqual(keys.script, keys.a, 'changing install-desktop.cjs must reinstall');
  assert.notEqual(keys.command, keys.a, 'changing the install-root command must reinstall');
  assert.notEqual(keys.lock, keys.a, 'changing a lockfile must reinstall');
  assert.notEqual(keys.version, keys.a, 'changing the Node version must reinstall');
  assert.match(keys.outside, /^error: install-desktop names .*stray\.cjs, outside the repo and the Node directory/);
});

function moduleLoads(source) {
  const { createRequire } = require('node:module');
  const { parseAst } = createRequire(path.resolve(__dirname, '../desktop/package.json'))('rollup/parseAst');
  const loads = [];
  const named = (node, name) => node?.type === 'Identifier' && node.name === name;
  const literal = node => {
    if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
    if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
    return null;
  };
  const load = (how, node) => {
    const target = literal(node);
    loads.push({ text: `${how}(${node ? source.slice(node.start, node.end) : ''})`, builtin: target !== null && target.startsWith('node:') });
  };
  const visit = (node, parent) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'CallExpression') {
      const { callee } = node;
      const member = callee.type === 'MemberExpression' && !callee.computed;
      if (named(callee, 'require')) load('require', node.arguments[0]);
      else if (member && ((named(callee.object, 'require') && callee.property.name === 'resolve') || (named(callee.object, 'module') && callee.property.name === 'require'))) {
        load(source.slice(callee.start, callee.end), node.arguments[0]);
      }
    }
    if (node.type === 'ImportExpression') load('import', node.source);
    if (named(node, 'require')) {
      const called = parent?.type === 'CallExpression' && parent.callee === node;
      const readsField = parent?.type === 'MemberExpression' && !parent.computed && (parent.property === node || (parent.object === node && ['main', 'resolve'].includes(parent.property.name)));
      const key = parent?.type === 'Property' && parent.key === node && !parent.computed;
      if (!called && !readsField && !key) loads.push({ text: `require passed around as a value (${source.slice(parent.start, parent.end)})`, builtin: false });
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(item => visit(item, node));
      else if (child && typeof child === 'object') visit(child, node);
    }
  };
  visit(parseAst(source), null);
  return loads;
}

test('install-desktop.cjs only loads node: built-ins, so the dependency cache key covers everything it runs', () => {
  const source = fs.readFileSync(path.join(scripts, 'install-desktop.cjs'), 'utf8');
  const loads = moduleLoads(source);
  assert.ok(loads.some(item => item.builtin), 'found no node: require in install-desktop.cjs; this guard read nothing');
  const local = loads.filter(item => !item.builtin).map(item => item.text);
  assert.deepEqual(local, [], `install-desktop.cjs loads ${local.join(', ')}; what it loads must also go into dependency_digest in local-windows.py, or a change there will reuse an old install on the Windows machine`);
  const outside = text => moduleLoads(text).filter(item => !item.builtin);
  const loadsAnotherFile = {
    'single quotes': "require('./plan.cjs');",
    'double quotes': 'require("./plan.cjs");',
    'template literal': 'require(`./plan.cjs`);',
    'spaces inside the call': "require ( './plan.cjs' );",
    'inside a function': "function later() { return require('./plan.cjs'); }",
    'dynamic import': "import('./plan.cjs');",
    'require.resolve': "require.resolve('./plan.cjs');",
    'module.require': "module.require('./plan.cjs');",
    'a package': "require('ws');",
    'a computed name': "const name = './plan.cjs'; require(name);",
    'a template with a substitution': "const base = 'plan'; require(`./${base}.cjs`);",
    'require under another name': "const load = require; load('./plan.cjs');",
  };
  for (const [form, text] of Object.entries(loadsAnotherFile)) assert.equal(outside(text).length, 1, `the guard must catch ${form}: ${text}`);
  const notALoad = {
    'a line comment': '// require("./plan.cjs")',
    'a block comment': "/* require('./plan.cjs') */",
    'a string': "const note = \"require('./plan.cjs')\";",
    'a method that happens to be called require': "const box = { require: () => 0 }; box.require('./plan.cjs');",
    'a node: built-in written as a template literal': 'require(`node:util`);',
  };
  for (const [form, text] of Object.entries(notALoad)) assert.deepEqual(outside(text), [], `the guard must ignore ${form}: ${text}`);
});

const consoleHarness = `import errno,io,subprocess
from pathlib import Path
base=Path(sys.argv[2]);scenario=sys.argv[3];platform=sys.argv[4];size=int(sys.argv[5])
report=os.fdopen(os.dup(1),'w')
reader,writer=os.pipe()
os.dup2(writer,1);os.dup2(writer,2);os.close(writer)
os.set_blocking(reader,False)
seen=[];line={'open':True}
def drain():
    while True:
        try:chunk=os.read(reader,65536)
        except BlockingIOError:return
        if not chunk:return
        seen.append(chunk.decode())
def hang_up():
    drain();os.close(reader);line['open']=False
class Windows22(io.RawIOBase):
    def __init__(self,raw):super().__init__();self.raw=raw
    def writable(self):return True
    def fileno(self):return self.raw.fileno()
    def write(self,data):
        try:return self.raw.write(data)
        except OSError:raise OSError(errno.EINVAL,'Invalid argument') from None
def windows22(stream):
    return io.TextIOWrapper(io.BufferedWriter(Windows22(stream.buffer.raw)),encoding=stream.encoding,errors=stream.errors,line_buffering=stream.line_buffering,write_through=stream.write_through)
if platform=='windows':sys.stdout=windows22(sys.stdout);sys.stderr=windows22(sys.stderr)
class Clock:
    def __init__(self):self.now=0.0
    def monotonic(self):return self.now
    def sleep(self,seconds):self.now+=seconds
r.time=Clock()
class Native:
    def wait_job_empty(self,name,terminate=False):pass
    def remove_task(self,name):pass
    def stop_children(self,name):pass
    def profile_snapshot(self):return {'directories':[],'registry':[],'disks':[]}
    def root_facts(self,path,directory):return Path(path).exists(),[]
    def create_job(self,name):return True
    def process(self,pid):
        if pid==os.getpid():return {'pid':pid,'active':True,'created100ns':'500','createdAt':'x'}
        if pid==7 and r.time.now<3:return {'pid':7,'active':True,'created100ns':'100','createdAt':'x'}
        return None
class Module:
    TEST_DIRECTORY=str(base)
    WindowsNative=Native
    def utc_now():return 'now'
class WindowsOs:
    name='nt'
    def __getattr__(self,name):return getattr(os,name)
r.load_native=lambda:Module
r.os=WindowsOs()
r.extended=lambda path:path
run_id='3'*32
directory=base/'d';root=directory/'runs'/run_id
root.mkdir(parents=True)
for name in ['root-acl.json','local-native.py','local-windows.py','candidate.bundle']:(root/name).write_text('{}')
node=base/'node'
node.write_text("""#!/bin/sh
if [ "$1" = "--version" ]; then echo v22.19.0; exit 0; fi
if [ "$2" = "--plan" ]; then echo '{"phases":[{"phase":"one"},{"phase":"two"}]}'; exit 0; fi
echo "lane summary from run.cjs"
exit 0
""")
node.chmod(0o755)
request={'runId':run_id,'commit':'4'*40,'root':str(root),'directory':str(directory),'node':str(node),'lane':'backend','files':[],'mirror':None,'waitSeconds':10}
(root/'request.json').write_text(json.dumps(request))
def validate_request(request,test_directory):
    if scenario=='early':hang_up();raise ValueError('Run root is not bound to this exact run ID')
    if scenario=='early-long':hang_up();raise ValueError('y'*size)
    return root,directory
r.validate_request=validate_request
r.start_msys_guard=lambda root,env:type('Guard',(),{'poll':lambda self:None})()
def acquire(native,module,request,root,directory,deadline):
    lock=directory/'run.lock';identity={'runId':request['runId']}
    r.save(root/'lock-owner.json',identity);os.link(root/'lock-owner.json',lock)
    return lock,identity
r.acquire=acquire
def clone(request,root,control):
    repo=root/'repo'
    (repo/'.github/workflows').mkdir(parents=True)
    (repo/'.github/workflows/windows-check.yml').write_text("node-version: '22.19.0'")
    (repo/'desktop').mkdir()
    for name in ['package-lock.json','desktop/package-lock.json']:(repo/name).write_text('{}')
    subprocess.run(['git','init','--quiet',str(repo)],check=True)
    return repo
r.clone=clone
ran=[]
def phase_run(native,request,root,phase,guard):
    ran.append(phase['phase'])
    if phase['phase']=='two' and scenario in ['between','disk','long']:hang_up()
    if phase['phase']=='two' and scenario=='long':print('x'*size,flush=True)
    if phase['phase']=='two' and scenario=='disk':raise OSError(errno.ENOSPC,'No space left on device')
    return {'exitCode':0,'seconds':1}
r.phase_run=phase_run
real_claim=r.claim_control
def claim_control(native,deadline,queue,short=False):
    if scenario=='queue':
        queue.mkdir(parents=True,exist_ok=True);(queue/'00000000000000000100-7').touch();hang_up()
    return real_claim(native,deadline,queue,short)
r.claim_control=claim_control
def exec_run(request):
    hang_up();print('exec script finished',flush=True);return 0
r.exec_run=exec_run
sys.argv=['local-windows.py','--exec-request' if scenario=='exec' else '--request',str(root/'request.json')]
try:code,raised=r.main(),None
except OSError as error:code,raised=None,f'{type(error).__name__}: {error}'
if line['open']:drain()
report.write(json.dumps({'code':code,'raised':raised,'ran':ran,'console':''.join(seen)}));report.flush()
`;

function consoleRun(t, scenario, platform = 'windows', size = 20000) {
  const base = scratch(t, `windows-console-${scenario}-`);
  const result = windowsRun(consoleHarness, [base, scenario, platform, String(size)], base);
  const control = path.join(base, 'd', 'runs', '3'.repeat(32), 'windows-check-results', 'control');
  const read = name => (fs.existsSync(path.join(control, name)) ? fs.readFileSync(path.join(control, name), 'utf8') : null);
  return { status: result.status, stderr: result.stderr, outcome: JSON.parse(result.stdout || '{}'), log: read('console.log'), error: read('error.json') };
}

test('Windows coordinator keeps running after the Mac end hangs up, and writes the rest of its console into the run log', runOptions, t => {
  const healthy = consoleRun(t, 'healthy');
  assert.equal(healthy.outcome.raised, null, healthy.stderr);
  assert.equal(healthy.status, 0, healthy.log);
  assert.equal(healthy.outcome.code, 0);
  assert.deepEqual(healthy.outcome.ran, ['one', 'two']);
  assert.match(healthy.outcome.console, /^one: exit 0, 1s\ntwo: exit 0, 1s\nlane summary from run\.cjs\n/m);
  assert.equal(healthy.log, null, 'a healthy console must not create console.log');

  const between = consoleRun(t, 'between');
  assert.equal(between.outcome.raised, null, `the coordinator let a console write error out: ${between.outcome.raised}`);
  assert.equal(between.status, 0, `the interpreter failed its exit-time flush: ${between.log}`);
  assert.equal(between.outcome.code, 0);
  assert.deepEqual(between.outcome.ran, ['one', 'two']);
  assert.match(between.outcome.console, /one: exit 0, 1s\n$/);
  assert.match(between.log, /^two: exit 0, 1s\nlane summary from run\.cjs\n/);
  assert.equal(between.outcome.console + between.log, healthy.outcome.console);
  assert.doesNotMatch(between.log, /Exception ignored/);

  const queued = consoleRun(t, 'queue');
  assert.equal(queued.outcome.raised, null, `the coordinator let a console write error out: ${queued.outcome.raised}`);
  assert.equal(queued.status, 0, `the interpreter failed its exit-time flush: ${queued.log}`);
  assert.equal(queued.outcome.code, 0);
  assert.equal(queued.outcome.console, '');
  assert.equal(queued.log, `Queued: 1 ahead of this run\n${healthy.outcome.console}`);
});

test('Windows coordinator still fails on any other OSError while its console is gone, logs its last error even before the run made its control folder, and guards the exec entry too', runOptions, t => {
  const disk = consoleRun(t, 'disk');
  assert.equal(disk.outcome.raised, null, `the coordinator let a console write error out: ${disk.outcome.raised}`);
  assert.equal(disk.status, 0, `the interpreter failed its exit-time flush: ${disk.log}`);
  assert.equal(disk.outcome.code, 1);
  assert.deepEqual(disk.outcome.ran, ['one', 'two']);
  assert.equal(JSON.parse(disk.error).type, 'OSError');
  assert.equal(disk.log.trimEnd().split('\n').at(-1), 'OSError: [Errno 28] No space left on device');

  const early = consoleRun(t, 'early');
  assert.equal(early.outcome.raised, null, `the coordinator let a console write error out: ${early.outcome.raised}`);
  assert.equal(early.status, 0, `the interpreter failed its exit-time flush: ${early.log}`);
  assert.equal(early.outcome.code, 1);
  assert.deepEqual(early.outcome.ran, []);
  assert.equal(early.error, null, 'the run never created its control folder; the console log must create it');
  assert.equal(early.log, 'ValueError: Run root is not bound to this exact run ID\n');

  const exec = consoleRun(t, 'exec');
  assert.equal(exec.outcome.raised, null, `the exec entry let a console write error out: ${exec.outcome.raised}`);
  assert.equal(exec.status, 0, `the interpreter failed its exit-time flush: ${exec.log}`);
  assert.equal(exec.outcome.code, 0);
  assert.equal(exec.log, 'exec script finished\n');
});

test('Windows coordinator logs the very write that hit the dead console whole and once, on either stream and past any buffer size', runOptions, t => {
  const healthy = consoleRun(t, 'healthy');
  const healthyRest = healthy.outcome.console.slice(healthy.outcome.console.indexOf('two: exit'));
  for (const platform of ['windows', 'posix']) {
    for (const size of [20000, 1048579]) {
      const label = `${platform}, ${size} characters`;
      const first = consoleRun(t, 'long', platform, size);
      assert.equal(first.outcome.raised, null, `${label}: the coordinator let a console write error out: ${first.outcome.raised}`);
      assert.equal(first.status, 0, `${label}: the interpreter failed its exit-time flush`);
      assert.equal(first.outcome.code, 0);
      assert.match(first.outcome.console, /one: exit 0, 1s\n$/);
      assert.equal(first.log, `${'x'.repeat(size)}\n${healthyRest}`, `${label}: the first stdout line after the hang-up must reach the log whole and once`);

      const last = consoleRun(t, 'early-long', platform, size);
      assert.equal(last.outcome.raised, null, `${label}: the coordinator let a console write error out: ${last.outcome.raised}`);
      assert.equal(last.status, 0, `${label}: the interpreter failed its exit-time flush`);
      assert.equal(last.outcome.code, 1);
      assert.equal(last.log, `ValueError: ${'y'.repeat(size)}\n`, `${label}: main's last stderr line after the hang-up must reach the log whole and once`);
    }
  }
});
