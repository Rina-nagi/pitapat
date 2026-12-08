import argparse
import base64
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import secrets
import subprocess
import sys
import tempfile
import zipfile

# 跑法自己起的编号：旧的 32 位十六进制和新的短编号都认。新编号只用小写字母和数字、不长于 16 个字，
# 好让运行根的整条路径过 redactSecrets 时不被当成钥匙遮掉，命令行也短。
RUN_ID_PATTERN = re.compile(r'[0-9a-f]{32}|[a-z0-9]{1,16}')
RUN_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'
RUN_ID_LENGTH = 12


def new_run_id():
    return ''.join(secrets.choice(RUN_ID_ALPHABET) for _ in range(RUN_ID_LENGTH))


def native_module():
    spec = importlib.util.spec_from_file_location('windows_check_native', Path(__file__).with_name('local-native.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def connect(args, command, data=b''):
    if not re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.-]*', args.user) or not re.fullmatch(r'[A-Za-z0-9\[][A-Za-z0-9.\[\]:-]*', args.host):
        raise ValueError('Invalid SSH host or user')
    result = subprocess.run(['ssh', '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=10', '-p', str(args.port), '-i', args.key,
                             f'{args.user}@{args.host}', command], input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if result.stderr:
        sys.stderr.write(result.stderr.decode('utf-8', errors='replace').replace(args.key, '<SSH identity>'))
    return result


def remote_root(args):
    native = native_module()
    root = str(PureWindowsPath(args.directory) / 'runs' / args.run_id)
    return native.check_work_root(root, native.TEST_DIRECTORY, False, [])


def fetch(args):
    payload = base64.b64encode(json.dumps({'root': remote_root(args), 'runId': args.run_id, 'directory': args.directory}).encode()).decode()
    script = """import base64,importlib.util,io,json,pathlib,sys,zipfile
p=json.loads(base64.b64decode('PAYLOAD'))
root=pathlib.Path(p['root']);results=root/'windows-check-results'
s=importlib.util.spec_from_file_location('native',root/'local-native.py');n=importlib.util.module_from_spec(s);s.loader.exec_module(n);a=n.WindowsNative()
plan=results/'control/plan.json'
phases=[row['phase'] for row in json.loads(plan.read_text(encoding='utf-8'))['phases']] if plan.exists() else []
jobs={phase:len(a.job_pids('Global\\\\mousecrew-windows-'+p['runId']+'-'+phase)) for phase in ['bootstrap',*phases]}
owner=root/'lock-owner.json';main_exited=True
if owner.exists():
 previous=json.loads(owner.read_text(encoding='utf-8'));current=a.process(previous['pid']);main_exited=not(current and current['active'] and current['created100ns']==previous['created100ns'])
lock=pathlib.Path(p['directory'])/'run.lock';released=not(lock.exists() and json.loads(lock.read_text(encoding='utf-8'))['runId']==p['runId'])
if any(jobs.values()) or not main_exited:raise RuntimeError('Run still owns processes; fetch after cleanup')
(results/'control/post-ssh-cleanup.json').write_text(json.dumps({'jobProcessCounts':jobs,'mainExited':main_exited,'ownLockReleased':released}),encoding='utf-8')
buffer=io.BytesIO()
with zipfile.ZipFile(buffer,'w',compression=zipfile.ZIP_DEFLATED) as archive:
 for path in results.rglob('*'):
  if path.lstat().st_file_attributes & 0x400:raise ValueError('Result tree contains a reparse point')
  if path.is_file():archive.write(path,path.relative_to(results).as_posix())
sys.stdout.write(base64.b64encode(buffer.getvalue()).decode())
""".replace('PAYLOAD', payload)
    encoded = base64.b64encode(script.encode('utf-8')).decode()
    command = 'py -3 -B -X utf8 -I -c "import base64;exec(base64.b64decode(\'' + encoded + '\'))"'
    result = connect(args, command)
    if result.returncode:
        raise RuntimeError(f'Result download failed ({result.returncode}); run {args.run_id} remains on Windows')
    content = base64.b64decode(result.stdout, validate=True)
    destination = Path(args.output)
    destination.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(io.BytesIO(content)) as archive:
        for entry in archive.infolist():
            name = PurePosixPath(entry.filename.replace('\\', '/'))
            if name.is_absolute() or '..' in name.parts or (entry.external_attr >> 16) & 0o170000 == 0o120000:
                raise ValueError('Unsafe result archive entry')
            path = destination.joinpath(*name.parts)
            if any(parent.is_symlink() for parent in [path, *path.parents]):
                raise ValueError('Result destination contains a symlink')
            if entry.is_dir():
                path.mkdir(parents=True, exist_ok=True)
            else:
                if path.exists():
                    raise ValueError('Result destination already contains a file; choose a fresh output directory')
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(archive.read(entry))
    summary_path = destination / 'summary/run-summary.json'
    if not summary_path.is_file():
        raise RuntimeError(f'Run {args.run_id} ended before producing a lane summary; partial results saved at {destination}')
    summary = json.loads(summary_path.read_text(encoding='utf-8'))
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    print(f'Results: {destination}; run: {args.run_id}')
    return summary


KNOWN_REDS_PATH = 'scripts/windows-check/known-reds.json'
TEST_PHASES = {'root-tests': 'test/', 'renderer-tests': 'desktop/renderer/test/'}


def git_text(repo, *args):
    result = subprocess.run(['git', '-C', str(repo), *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    return result.returncode, result.stdout.strip(), result.stderr.strip()


def remote_default_ref(repo):
    for ref in ['origin/HEAD', 'origin/main', 'origin/master']:
        code, _, _ = git_text(repo, 'rev-parse', '--verify', '--quiet', ref)
        if code == 0:
            if ref == 'origin/HEAD':
                _, short, _ = git_text(repo, 'rev-parse', '--abbrev-ref', 'origin/HEAD')
                return short if short.startswith('origin/') else 'origin/' + short
            return ref
    raise RuntimeError('找不到远端默认分支（origin/HEAD、origin/main、origin/master 都没有）')


def triage_affected(repo, commit, changed):
    # 返回 (None, 原因) 表示分不出、所有测试都算牵到；或 (集合, None)。
    code, head, _ = git_text(repo, 'rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}')
    if code or head != commit:
        return None, '--repo 那棵树的 HEAD 不是 --commit'
    _, status, _ = git_text(repo, 'status', '--porcelain')
    if status:
        return None, '--repo 那棵树有没提交的改动'
    if not changed:
        return set(), None
    tool = Path(__file__).resolve().parents[2] / 'kit/tools/affected-tests.py'
    result = subprocess.run([sys.executable, '-B', '-I', str(tool), str(repo), '--direct', '--bundled', 'desktop/renderer/',
                             '--files', *sorted(changed), '--list'],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if result.returncode == 3:
        reason = (result.stderr.strip().splitlines() or ['原因不明'])[0]
        return None, 'affected-tests 要跑全量：' + reason.removeprefix('跑全量：')
    if result.returncode != 0:
        return None, f'affected-tests 退出 {result.returncode}'
    return {line.strip() for line in result.stdout.splitlines() if line.strip()}, None


def repo_relative(file_name):
    # 那台的绝对路径取 \\repo\\ 之后那段，换成正斜杠；没有 \\repo\\ 返回 None。
    match = re.search(r'\\repo\\(.+)$', file_name)
    if not match:
        return None
    return match[1].replace('\\', '/')


def triage_results(output, repo, commit, base=None):
    repo = str(Path(repo).resolve())
    code, resolved, _ = git_text(repo, 'rev-parse', '--verify', '--end-of-options', commit + '^{commit}')
    if code:
        raise RuntimeError(f'--commit 认不出来：{commit}')
    commit = resolved
    ref = remote_default_ref(repo)
    _, remote_head, _ = git_text(repo, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}')
    if base is None:
        code, base, error = git_text(repo, 'merge-base', ref, commit)
        if code:
            raise RuntimeError('找不到分叉点：' + error)
    else:
        code, resolved_base, _ = git_text(repo, 'rev-parse', '--verify', '--end-of-options', base + '^{commit}')
        if code:
            raise RuntimeError(f'--base 认不出来：{base}')
        base = resolved_base
    _, diff, _ = git_text(repo, 'diff', '--name-only', '-z', base, commit)
    changed = {name for name in diff.split('\0') if name}
    affected, unsure = triage_affected(repo, commit, changed)
    code, known_text, error = git_text(repo, 'show', f'{remote_head}:{KNOWN_REDS_PATH}')
    known = {}
    known_source = None
    if code == 0 and known_text:
        known = json.loads(known_text)
        known_source = remote_head
    output = Path(output)
    lane_rows = []
    lane_summary = output / 'summary/run-summary.json'
    if lane_summary.is_file():
        lane_rows = json.loads(lane_summary.read_text(encoding='utf-8'))
    lane_skipped = {row.get('phase') for row in lane_rows if row.get('skipped') is True}
    incomplete = []
    blocked_phases = []
    red_files = []
    for phase in TEST_PHASES:
        summary = output / phase / 'summary.json'
        if not summary.is_file():
            if phase not in lane_skipped:
                incomplete.append(phase)
            continue
        data = json.loads(summary.read_text(encoding='utf-8'))
        if data.get('skipped') is True:
            continue
        tests = data.get('tests') or {}
        if not tests.get('complete'):
            incomplete.append(phase)
            continue
        for row in (tests.get('failedFiles') or []) + (tests.get('unreportedFiles') or []):
            name = row.get('file') if isinstance(row, dict) else row
            red_files.append((phase, repo_relative(str(name))))
    for row in lane_rows:
        if row.get('phase') in TEST_PHASES or row.get('skipped') is True or row.get('ok') is True:
            continue
        if row.get('phase'):
            blocked_phases.append(row['phase'])
    # 在名单上且这一轮没牵到 ⇒ 只记；其余一律挡。
    blocking = []
    noted = []
    for phase, name in red_files:
        if name is not None and name in known and affected is not None and name not in affected:
            noted.append((name, known[name].get('fix', '')))
        elif name is None:
            blocking.append(('(红文件路径里没有 \\repo\\，认不出是哪份)', phase))
        elif name not in known:
            blocking.append((name, '不在名单上'))
        else:
            blocking.append((name, '在名单上但这一轮牵到了它' if unsure is None else '分不出牵没牵到（' + unsure + '），保守算挡'))
    verdict = {
        'base': base, 'commit': commit, 'knownRedsCommit': known_source, 'incompletePhases': incomplete,
        'blockedPhases': blocked_phases,
        'blocking': [{'file': name, 'why': why} for name, why in blocking],
        'noted': [{'file': name, 'fix': fix} for name, fix in noted],
        'affectedUnsure': unsure,
    }
    (output / 'triage.json').write_text(json.dumps(verdict, ensure_ascii=False, indent=2), encoding='utf-8')
    parts = []
    if blocking:
        parts.append('挡交审 ' + str(len(blocking)) + ' 份（' + '、'.join(name for name, _ in blocking) + '）')
    if noted:
        parts.append('只记 ' + str(len(noted)) + ' 份（' + '、'.join(name + ' — ' + fix for name, fix in noted) + '）')
    if incomplete:
        parts.append('没跑完的段：' + '、'.join(incomplete))
    if blocked_phases:
        parts.append('没过的其它段：' + '、'.join(blocked_phases))
    if not blocking and not incomplete and not blocked_phases:
        parts.append('没有挡交审的红')
    parts.append('起点 ' + base[:7] + '、名单 ' + (known_source[:7] if known_source else '无（那个提交上没有名单，按空算）'))
    if unsure:
        parts.append('牵到范围分不出：' + unsure)
    return 'Windows 分诊：' + '；'.join(parts)


def triage_action(args):
    line = triage_results(args.output, args.repo, args.commit, args.base)
    print(line)
    return 0


def bundle(args):
    repo = Path(args.repo).resolve()
    commit = subprocess.check_output(['git', '-C', str(repo), 'rev-parse', '--verify', '--end-of-options', args.commit + '^{commit}'], text=True).strip()
    reference = 'refs/windows-check/' + args.run_id
    with tempfile.TemporaryDirectory(prefix='windows-check-bundle-') as temporary:
        path = Path(temporary) / 'candidate.bundle'
        subprocess.run(['git', '-C', str(repo), 'update-ref', reference, commit, ''], check=True)
        try:
            subprocess.run(['git', '-C', str(repo), 'bundle', 'create', str(path), reference], check=True)
            content = path.read_bytes()
        finally:
            subprocess.run(['git', '-C', str(repo), 'update-ref', '-d', reference, commit], check=True)
    return {'commit': commit, 'reference': reference, 'bundle': base64.b64encode(content).decode(),
            'bundleSha256': hashlib.sha256(content).hexdigest()}


def run(args):
    root = remote_root(args)
    candidate = bundle(args)
    sources = {name: subprocess.check_output(['git', '-C', str(Path(args.repo).resolve()), 'show',
                                              f"{candidate['commit']}:scripts/windows-check/{name}"]).decode('utf-8')
               for name in ['local-native.py', 'local-windows.py']}
    payload = {**candidate, 'sources': sources, 'root': root, 'directory': str(PureWindowsPath(root).parent.parent), 'runId': args.run_id, 'node': args.node,
               'lane': args.lane, 'files': args.files, 'mirror': args.mirror, 'waitSeconds': args.wait_seconds}
    bootstrap = """import base64,hashlib,json,os,pathlib,subprocess,sys,types
p=json.loads(sys.stdin.buffer.read())
n=types.ModuleType('windows_check_native')
exec(compile(p['sources']['local-native.py'],'local-native.py','exec'),n.__dict__)
a=n.WindowsNative()
root=pathlib.Path(p['root'])
exists,reparses=a.root_facts(root,n.TEST_DIRECTORY)
n.check_work_root(str(root),n.TEST_DIRECTORY,exists,reparses)
if not a.create_job('Global\\\\mousecrew-windows-'+p['runId']+'-bootstrap'):raise ValueError('Run ID is already active')
root.parent.mkdir(parents=True,exist_ok=True)
a.prepare_root(str(root),n.TEST_DIRECTORY)
content=base64.b64decode(p.pop('bundle'),validate=True)
if hashlib.sha256(content).hexdigest()!=p.pop('bundleSha256'):raise ValueError('Bundle transfer integrity mismatch')
(root/'candidate.bundle').write_bytes(content)
for name,source in p.pop('sources').items():(root/name).write_text(source,encoding='utf-8')
(root/'request.json').write_text(json.dumps(p),encoding='utf-8')
code=subprocess.call([sys.executable,'-B','-X','utf8','-I',str(root/'local-windows.py'),'--request',str(root/'request.json')])
sys.exit(code)
"""
    encoded = base64.b64encode(bootstrap.encode('utf-8')).decode()
    command = 'py -3 -B -X utf8 -I -c "import base64;exec(base64.b64decode(\'' + encoded + '\'))"'
    print(f'Windows run: {args.run_id}', flush=True)
    result = connect(args, command, json.dumps(payload).encode('utf-8'))
    if result.stdout:
        print(result.stdout.decode('utf-8', errors='replace').replace(args.key, '<SSH identity>'), end='')
    fetch_error = None
    try:
        fetch(args)
    except RuntimeError as error:
        fetch_error = error
    try:
        print(triage_results(args.output, args.repo, args.commit, args.base))
    except Exception as error:
        print('Windows 分诊：分不出——' + str(error))
    if fetch_error is not None:
        raise fetch_error
    return result.returncode


def exec_run(args):
    script = Path(args.script)
    # 诊断脚本在运行根里落进 exec-script/ 子目录：跑法文件（协调器、local-native、request.json）
    # 由 bootstrap 写在这一层，同名脚本会盖掉它们。入口守门只放行字母数字和 _ . -（和 Windows 端
    # validate_request 同一条）：冒号在 Windows 是驱动器/流语义、斜杠是路径，落到这台之前就得拒；
    # 保留名、点开头、点或空格结尾照旧拒（probe.py. 和 probe.py 在 Windows 上是同一个文件）。
    reserved = {'local-native.py', 'local-windows.py', 'request.json'}
    if (not re.fullmatch(r'[A-Za-z0-9_.-]+', script.name) or script.name in reserved
            or script.name.startswith('.') or script.name.endswith(('.', ' '))):
        raise ValueError('exec script name would collide with the runner layout: ' + script.name)
    suffix = script.suffix.lower()
    if suffix not in ['.ps1', '.py']:
        raise ValueError('exec only accepts .ps1 and .py scripts; got ' + (suffix or '(no suffix)'))
    content = script.read_bytes()
    if len(content) > 1024 * 1024:
        raise ValueError('exec script is over 1 MiB')
    root = remote_root(args)
    native_source = (Path(__file__).with_name('local-native.py')).read_text(encoding='utf-8')
    windows_source = (Path(__file__).with_name('local-windows.py')).read_text(encoding='utf-8')
    payload = {'root': root, 'directory': args.directory, 'runId': args.run_id, 'node': args.node,
               'limitSeconds': args.limit_seconds, 'waitSeconds': args.wait_seconds,
               'scriptFile': script.name, 'scriptContent': base64.b64encode(content).decode(),
               'sources': {'local-native.py': native_source, 'local-windows.py': windows_source}}
    if args.with_candidate:
        payload.update(bundle(args))
    bootstrap = """import base64,hashlib,json,pathlib,subprocess,sys,types
p=json.loads(sys.stdin.buffer.read())
n=types.ModuleType('windows_check_native')
exec(compile(p['sources']['local-native.py'],'local-native.py','exec'),n.__dict__)
a=n.WindowsNative()
root=pathlib.Path(p['root'])
exists,reparses=a.root_facts(root,n.TEST_DIRECTORY)
n.check_work_root(str(root),n.TEST_DIRECTORY,exists,reparses)
if not a.create_job('Global\\\\mousecrew-windows-'+p['runId']+'-bootstrap'):raise ValueError('Run ID is already active')
root.parent.mkdir(parents=True,exist_ok=True)
a.prepare_root(str(root),n.TEST_DIRECTORY)
for name,source in p['sources'].items():(root/name).write_text(source,encoding='utf-8')
scriptdir=root/'exec-script'
scriptdir.mkdir()
(scriptdir/p['scriptFile']).write_bytes(base64.b64decode(p['scriptContent']))
request={'runId':p['runId'],'root':str(root),'directory':p['directory'],'node':p['node'],'lane':'','files':[],'mirror':None,
 'waitSeconds':p['waitSeconds'],'exec':True,'scriptFile':'exec-script\\\\'+p['scriptFile'],'limitSeconds':p['limitSeconds']}
if 'bundle' in p:
 content=base64.b64decode(p['bundle'],validate=True)
 if hashlib.sha256(content).hexdigest()!=p['bundleSha256']:raise ValueError('Bundle transfer integrity mismatch')
 (root/'candidate.bundle').write_bytes(content)
 request.update({'commit':p['commit'],'reference':p['reference']})
(root/'request.json').write_text(json.dumps(request),encoding='utf-8')
code=subprocess.call([sys.executable,'-B','-X','utf8','-I',str(root/'local-windows.py'),'--exec-request',str(root/'request.json')])
sys.exit(code)
"""
    encoded = base64.b64encode(bootstrap.encode('utf-8')).decode()
    command = 'py -3 -B -X utf8 -I -c "import base64;exec(base64.b64decode(\'' + encoded + '\'))"'
    print(f'Windows exec: {args.run_id}', flush=True)
    result = connect(args, command, json.dumps(payload).encode('utf-8'))
    if result.stdout:
        print(result.stdout.decode('utf-8', errors='replace').replace(args.key, '<SSH identity>'), end='')
    fetch(args)
    return result.returncode


class GivenValue(argparse.Action):
    # 存值的同时记下命令行上给过它：--wait-seconds 的默认 0 是 run / exec 的「锁占着就拒」，
    # stop 省略时等 300，靠这个分清省略和显式 0。
    def __call__(self, parser, namespace, values, option_string=None):
        setattr(namespace, self.dest, values)
        setattr(namespace, self.dest + '_given', True)


def stop(args):
    root = remote_root(args)
    # 省略才等 300；显式给的照发，0 也是（远端写完 stop-request 只看一轮就报停没停）。
    wait = args.wait_seconds if getattr(args, 'wait_seconds_given', False) else 300
    payload = base64.b64encode(json.dumps({'root': root, 'runId': args.run_id, 'directory': args.directory, 'timeout': wait}).encode()).decode()
    script = """import base64,importlib.util,json,pathlib,sys,time
p=json.loads(base64.b64decode('PAYLOAD'))
root=pathlib.Path(p['root']);control=root/'windows-check-results'/'control'
s=importlib.util.spec_from_file_location('native',root/'local-native.py');n=importlib.util.module_from_spec(s);s.loader.exec_module(n);a=n.WindowsNative()
control.mkdir(parents=True,exist_ok=True)
(control/'stop-request.json').write_text(json.dumps({'at':n.utc_now(),'runId':p['runId']}),encoding='utf-8')
owner=root/'lock-owner.json'
def load_identity():
    if owner.exists():
        return json.loads(owner.read_text(encoding='utf-8'))
    lock=pathlib.Path(p['directory'])/'run.lock'
    try:
        row=json.loads(lock.read_text(encoding='utf-8'))
        if row.get('runId')==p['runId'] and row.get('pid') and row.get('created100ns'):return row
    except (OSError,json.JSONDecodeError):
        pass
    return None
plan=control/'plan.json'
deadline=time.monotonic()+p['timeout']
def coordinator_scan():
    # 空管道时 ConvertTo-Json 不出字、空串读 JSON 会抛：先拢成数组，空表打 []。
    try:
        rows=a.powershell_json("$rows=@(Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'python*' -and $_.CommandLine -and $_.CommandLine.Contains('local-windows.py') -and $_.CommandLine.Contains('RUNID') } | Select-Object ProcessId,CreationDate,CommandLine);if($rows.Count -eq 0){'[]'}else{ConvertTo-Json -InputObject $rows -Compress}".replace('RUNID',p['runId']))
        if isinstance(rows,dict):rows=[rows]
        return rows or []
    except Exception as error:
        return {'scanError':str(error)[:200]}
while True:
    identity=load_identity()
    if identity:
        current=a.process(identity['pid'])
        known=current is not None
        main_exited=not(current and current['active'] and current['created100ns']==str(identity['created100ns']))
        unknown=False
    else:
        scan=coordinator_scan()
        if isinstance(scan,dict):
            known=False;main_exited=False;unknown=True
        elif scan:
            known=True;main_exited=False;unknown=False
        else:
            known=True;main_exited=True;unknown=False
    phases=[row['phase'] for row in json.loads(plan.read_text(encoding='utf-8'))['phases']] if plan.exists() else []
    lock=pathlib.Path(p['directory'])/'run.lock'
    released=not(lock.exists() and json.loads(lock.read_text(encoding='utf-8'))['runId']==p['runId'])
    jobs={phase:len(a.job_pids('Global\\\\mousecrew-windows-'+p['runId']+'-'+phase)) for phase in phases}
    if main_exited and released and not any(jobs.values()):
        print(json.dumps({'stopped':True,'coordinatorExited':True,'lockReleased':True,'jobsEmpty':True},ensure_ascii=False));sys.exit(0)
    if time.monotonic()>=deadline:
        report={'stopped':False,'coordinatorExited':main_exited,'lockReleased':released,'jobs':jobs,
            'note':'coordinator did not finish within the timeout; NOT escalating to kills; run stop again to keep waiting, or decide on the ticket'}
        if unknown:
            report['coordinatorUnknown']=True
            report['note']='coordinator identity never appeared (it may still be queued); cannot tell running from exited, NOT escalating; run stop again to keep waiting, or decide on the ticket'
        elif not main_exited and identity:
            live=a.process(identity['pid']) or {}
            report['coordinatorProcess']={'pid':identity['pid'],'active':live.get('active'),'created100ns':live.get('created100ns')}
        elif not identity and isinstance(scan,list):
            report['coordinatorScan']=[{'pid':row.get('ProcessId'),'cmd':str(row.get('CommandLine') or '')[:160]} for row in scan]
        print(json.dumps(report,ensure_ascii=False));sys.exit(2)
    time.sleep(2)
""".replace('PAYLOAD', payload)
    encoded = base64.b64encode(script.encode('utf-8')).decode()
    command = 'py -3 -B -X utf8 -I -c "import base64;exec(base64.b64decode(\'' + encoded + '\'))"'
    result = connect(args, command)
    text = result.stdout.decode('utf-8', errors='replace').strip()
    print(text)
    return result.returncode


def redact(args, text):
    return text.replace(args.key, '<SSH identity>') if args.key else text


def main():
    parser = argparse.ArgumentParser(description='Send one committed Windows candidate over SSH, run the existing lane, and fetch its unchanged result layout. Only the key path is passed to ssh -i; no key contents are read. All remote files stay below D:\\mousecrew-test. No Electron starts on Mac. The limited UI task expires after the plan phase+prepare limit plus a 60-second margin, with DeleteExpiredTaskAfter=PT0S; normal cleanup is by the parent, interrupted cleanup is by Task Scheduler. Report if the task remains 10 minutes past EndBoundary.', epilog='只点一份界面测试：python3 scripts/windows-check/local-mac.py run --host <Windows地址> --user <用户> --key <钥匙路径> --directory D:\\\\mousecrew-test\\\\runner --node <portable-node.exe> --commit <提交> --lane full --files desktop/renderer/test/hub-rendering.test.mjs --output <新结果目录>。根名单为空且 Electron 还未准备好时，terminal/pi 可能报 ENOENT；renderer 仍照原 prepare 运行。')
    parser.add_argument('action', choices=['run', 'fetch', 'stop', 'exec', 'triage'], help='run a candidate, fetch a prior/disconnected run, ask one to stop itself, run one diagnostic script under the same machine lock, or triage already-fetched results')
    parser.add_argument('--host', default=os.environ.get('WINDOWS_CHECK_HOST'), help='ssh 目标；run/fetch/stop/exec 必填，triage 不用')
    parser.add_argument('--user', default=os.environ.get('WINDOWS_CHECK_USER'))
    parser.add_argument('--key', default=os.environ.get('WINDOWS_CHECK_KEY'), help='<钥匙路径>; never copied or logged')
    parser.add_argument('--port', type=int, default=22)
    parser.add_argument('--directory', help='persistent lock directory below D:\\mousecrew-test; each run gets a fresh runs/<id> work root; installed dependencies are shared in D:\\mousecrew-test\\dep-cache')
    parser.add_argument('--output', required=True, help='fresh Mac directory for windows-check-results contents')
    parser.add_argument('--run-id', help='fetch only: exact run ID printed by run (legacy 32-hex or the shorter lowercase one); run always generates a fresh ID')
    parser.add_argument('--repo', default=str(Path(__file__).resolve().parents[2]))
    parser.add_argument('--commit', default='HEAD', action=GivenValue, help='committed candidate including the local runner; main works after merge')
    parser.add_argument('--node', help='official portable Windows node.exe path; version must match windows-check.yml')
    parser.add_argument('--lane', choices=['backend', 'full'], default='backend')
    parser.add_argument('--files', nargs='*', default=[], help='repository-relative test files; use full for renderer and test/e2e files')
    parser.add_argument('--mirror', help='装 Electron 程序走的镜像，默认不带（走 GitHub）：那台的 Electron 缓存按下载地址分格存，换了下载源就认不到已经下好的那份、只能现下，那台网速时快时慢，慢的时候装依赖那段 900 秒下不完；要带先确认那一格缓存里有这个版本。仅递 ELECTRON_MIRROR，仍按包内 checksums.json 校验，不改 npm 源或锁文件')
    parser.add_argument('--wait-seconds', type=int, default=0, action=GivenValue, help='wait for the single-run lock, otherwise reject with its owner/start time; for stop: how long to wait for the run to end (default 300)')
    parser.add_argument('--base', help='triage: compare against this commit instead of the fork point with the remote default branch')
    parser.add_argument('--script', help='exec: local .ps1 or .py script uploaded and run once under the machine-wide control Job')
    parser.add_argument('--with-candidate', action='store_true', help='exec: also send --commit as a git bundle; the coordinator checks it out under the run root and gives its path to the script as MOUSECREW_EXEC_REPO (removed with the run root)')
    parser.add_argument('--limit-seconds', type=int, help='exec: at most this many seconds before the whole process tree is collected and the result marked timed-out; at most 300 makes it a short job that queues ahead of waiting long jobs')
    args = parser.parse_args()
    if args.action in ['run', 'exec']:
        if args.run_id:
            parser.error('--run-id is fetch/stop-only; ' + args.action + ' generates its own unique ID')
        args.run_id = new_run_id()
    if args.action in ['run', 'fetch', 'stop', 'exec'] and (not args.host or not args.user or not args.key or not args.directory):
        parser.error(args.action + ' requires --host, --user, --key and --directory')
    if args.action in ['run', 'fetch', 'stop', 'exec'] and (not args.run_id or not RUN_ID_PATTERN.fullmatch(args.run_id) or args.wait_seconds < 0 or not 1 <= args.port <= 65535):
        parser.error('Invalid run ID, wait duration, or SSH port')
    if args.action in ['run', 'exec'] and not args.node:
        parser.error(args.action + ' requires --node')
    if args.action == 'stop' and not args.run_id:
        parser.error('stop requires --run-id')
    if args.action == 'exec':
        if not args.script:
            parser.error('exec requires --script')
        if args.limit_seconds is None or args.limit_seconds < 1:
            parser.error('exec requires --limit-seconds of at least 1')
        if getattr(args, 'commit_given', False) and not args.with_candidate:
            parser.error('exec only sends --commit together with --with-candidate')
    elif args.with_candidate:
        parser.error('--with-candidate is exec-only')
    if args.action == 'triage' and not args.commit:
        parser.error('triage requires --commit')
    try:
        if args.action == 'fetch':
            fetch(args)
            return 0
        if args.action == 'stop':
            return stop(args)
        if args.action == 'exec':
            return exec_run(args)
        if args.action == 'triage':
            return triage_action(args)
        return run(args)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, zipfile.BadZipFile) as error:
        print(redact(args, str(error)), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
