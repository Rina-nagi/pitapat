import argparse
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
import signal
import stat
import subprocess
import sys
import time
import traceback


def load_native():
    spec = importlib.util.spec_from_file_location('windows_check_native', Path(__file__).with_name('local-native.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf-8')


def read(path):
    return json.loads(path.read_text(encoding='utf-8'))


def describe(error):
    frames = traceback.extract_tb(error.__traceback__)[-4:]
    return {'type': type(error).__name__, 'message': str(error),
            'where': [f'{Path(frame.filename).name}:{frame.lineno} {frame.name}' for frame in frames]}


def job_name(run_id, phase):
    return 'Global\\mousecrew-windows-' + run_id + '-' + phase


def control_job():
    return 'Global\\mousecrew-windows-control'


class StopRequested(RuntimeError):
    pass


control_dir = None


def stop_requested(control=None):
    target = control or control_dir
    return target is not None and (target / 'stop-request.json').exists()


KEPT = {'windows-check-results', 'local-native.py', 'lock-owner.json'}

# 旧的 32 位十六进制和新的短编号都认；新编号只用小写字母和数字、不长于 16 个字。
RUN_ID = r'(?:[0-9a-f]{32}|[a-z0-9]{1,16})'


def valid_run_id(value):
    return isinstance(value, str) and re.fullmatch(RUN_ID, value) is not None


def extended(path):
    return '\\\\?\\' + os.path.abspath(path) if os.name == 'nt' else path


def writable(function, path, error):
    if not isinstance(error, PermissionError):
        raise error
    os.chmod(path, stat.S_IWRITE, follow_symlinks=False)
    function(path)


def prune(root):
    failures = []
    def collect(function, path, error):
        try:
            writable(function, path, error)
        except OSError as failure:
            failures.append(f'{path}: {failure}')
    for entry in root.iterdir():
        if entry.name in KEPT:
            continue
        if entry.is_dir() and not entry.is_symlink() and not entry.is_junction():
            shutil.rmtree(extended(entry), onexc=collect)
        else:
            try:
                os.unlink(extended(entry))
            except OSError as error:
                collect(os.unlink, extended(entry), error)
    return failures


QUEUE_TICKET = re.compile(r'(\d{20})-(\d+)')
SHORT_QUEUE_TICKET = re.compile(r's(\d{20})-(\d+)')
QUEUE_JUMP_LIMIT = 3


def parse_ticket(name):
    # 返回 (created100ns 整数, pid, 是不是短号)；认不出格式的返回 None。短号带 s 前缀，
    # 旧跑法的 \\d{20}-\\d+ 认不出它、会跳过不删；旧格式的号在新跑法里一律算长活。
    short = SHORT_QUEUE_TICKET.fullmatch(name)
    if short:
        return int(short[1]), int(short[2]), True
    long = QUEUE_TICKET.fullmatch(name)
    if long:
        return int(long[1]), int(long[2]), False
    return None


def ticket_alive(native, entry, parsed):
    process = native.process(parsed[1])
    if process and process['active'] and process['created100ns'] == str(parsed[0]):
        return True
    entry.unlink(missing_ok=True)
    return False


def read_jumps(queue):
    # 缺文件（还没短号拿过锁）才是空账；读坏的账 ⛔ 当空——计数清零会让防饿死失效，直接抛。
    path = queue / 'jumps.json'
    return json.loads(path.read_text(encoding='utf-8')) if path.exists() else {}


def record_short_acquisition(native, queue, ticket):
    # 短号拿到锁：排在它前面、还活着的长号各被插了一回，计数落盘；票没了的计数清掉。
    # 同一时刻只有一个人拿得到控制 Job，写这份计数不需要再加锁。
    mine = parse_ticket(ticket.name)
    jumps = read_jumps(queue)
    changed = False
    passed = []
    for entry in list(queue.iterdir()):
        parsed = parse_ticket(entry.name)
        if parsed is None or parsed[2] or entry.name == ticket.name or parsed[0] >= mine[0]:
            continue
        if ticket_alive(native, entry, parsed):
            passed.append((parsed[0], entry.name))
    # 只计被插到的：队里第一个插满的长号是墙，墙那边的长号这次没被插到。
    for _, name in sorted(passed):
        if jumps.get(name, 0) >= QUEUE_JUMP_LIMIT:
            break
        jumps[name] = jumps.get(name, 0) + 1
        changed = True
    for key in list(jumps):
        if not (queue / key).exists():
            del jumps[key]
            changed = True
    if changed:
        temporary = queue / (ticket.name + '.jumps.tmp')
        temporary.write_text(json.dumps(jumps), encoding='utf-8')
        os.replace(temporary, queue / 'jumps.json')


def claim_control(native, deadline, queue, short=False):
    me = native.process(os.getpid())
    queue.mkdir(parents=True, exist_ok=True)
    ticket = queue / f"{'s' if short else ''}{int(me['created100ns']):020d}-{me['pid']}"
    ticket.touch()
    try:
        return wait_for_control(native, deadline, queue, ticket)
    finally:
        ticket.unlink(missing_ok=True)


def queued_ahead(native, queue, ticket):
    # 判优确定性：短号能跳过前面每一个没被插满的长号，哪怕它在长号后面——
    # 不然两边 ahead 各算各的，先到的长号会抢在短号前面拿锁。插满 3 回的长号是一堵墙：
    # 它自己挡后面的短号，墙那边的长号短号也够不着。一个队里按这个口径永远恰有一个人 ahead 为 0。
    mine = parse_ticket(ticket.name)
    jumps = read_jumps(queue)
    rows = []
    for entry in list(queue.iterdir()):
        parsed = parse_ticket(entry.name)
        if parsed is None:
            continue
        if entry.name == ticket.name:
            rows.append((parsed[0], parsed[2], entry.name))
            continue
        if not ticket_alive(native, entry, parsed):
            continue
        rows.append((parsed[0], parsed[2], entry.name))
    ahead = [row for row in rows if row[0] < mine[0]]

    def short_entitled_between(x_created, x_name):
        # 长号 X 该让位 ⇔ 它身后有个短号，且 X 与那短号之间的长号都跳得动——短号跳过 X 不需要 X 自己跳得动，
        # X 让位就够了；中间任何一堵插满的墙都会挡住那个短号。X 自己跳不动（插满）永远不让。
        for created, short, _ in rows:
            if not short or created <= x_created:
                continue
            between = sorted(row for row in rows if x_created < row[0] < created and not row[1])
            if all(jumps.get(lname, 0) < QUEUE_JUMP_LIMIT for _, _, lname in between):
                return True
        return False

    if mine[2]:
        wall = False
        count = 0
        for created, short, name in sorted(ahead):
            if short:
                count += 1
                continue
            if jumps.get(name, 0) >= QUEUE_JUMP_LIMIT:
                wall = True
            count += 1 if wall else 0
        return count

    count = 0
    for created, short, name in sorted(ahead):
        if short:
            count += 1
        elif not (jumps.get(name, 0) < QUEUE_JUMP_LIMIT and short_entitled_between(created, name)):
            count += 1
    # 自己就算队首也不能抢：只要我跳得动、身后就有个够得着我的短号在等，它先拿。
    if jumps.get(ticket.name, 0) < QUEUE_JUMP_LIMIT and short_entitled_between(mine[0], ticket.name):
        count += 1
    return count


def wait_for_control(native, deadline, queue, ticket):
    name = control_job()
    reported = None
    while True:
        if stop_requested():
            raise StopRequested('stop requested while queued for the machine-wide control Job')
        ahead = queued_ahead(native, queue, ticket)
        if ahead:
            if ahead != reported:
                print(f'Queued: {ahead} ahead of this run', flush=True)
                reported = ahead
            if time.monotonic() >= deadline:
                raise RuntimeError('Single-run Job is occupied; this run did not start')
            time.sleep(1)
            continue
        try:
            if native.create_job(name):
                if parse_ticket(ticket.name)[2]:
                    record_short_acquisition(native, queue, ticket)
                return name
        except OSError as error:
            raise RuntimeError('Could not create the machine-wide control Job') from error
        processes = [native.process(pid) for pid in native.job_pids(name)]
        active = [process for process in processes if process and process['active']]
        # 空锁是换手那一瞬：Job 先建后放进锁主，旧锁主退后名字也会被别的等锁者手里的短句柄撑一下。
        if not active:
            if time.monotonic() >= deadline:
                raise RuntimeError('Machine-wide control Job is occupied; its owner is still claiming it')
            time.sleep(1)
            continue
        owner = min(active, key=lambda process: int(process['created100ns']))
        script = "(Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = " + str(owner['pid']) + "').CommandLine | ConvertTo-Json -Compress"
        failure = None
        try:
            command = native.powershell_json(script)
        except json.JSONDecodeError:
            command = None
        except RuntimeError as error:
            command, failure = None, error
        current = native.process(owner['pid'])
        if not current or not current['active'] or current['created100ns'] != owner['created100ns']:
            continue
        if failure:
            raise failure
        match = re.search(r'\\runs\\(' + RUN_ID + r')\\request\.json(?:"|\s|$)', command or '')
        if not match:
            raise RuntimeError('Machine-wide control Job owner does not identify a Windows run')
        print(f"Busy: {os.environ.get('USERNAME', 'current-user')} started {owner['createdAt']}; run {match[1]}", flush=True)
        if time.monotonic() >= deadline:
            raise RuntimeError('Single-run Job is occupied; this run did not start')
        time.sleep(1)


CLAUDE_LAUNCHERS = ['claude', 'claude.exe', 'claude.cmd', 'claude.bat', 'claude.com', 'claude.ps1']


def holds_claude(directory):
    return any(Path(directory, name).is_file() for name in CLAUDE_LAUNCHERS)


def without_claude(value):
    entries = value.split(os.pathsep)
    kept = [entry for entry in entries if not (entry and holds_claude(entry))]
    return os.pathsep.join(kept), len(entries) - len(kept)


def interpreter_directory():
    directory = str(Path(sys.executable).parent)
    return None if holds_claude(directory) else directory


def environment(request, temporary):
    names = ['Path', 'PATH', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'SystemDrive',
             'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']
    env = {name: os.environ[name] for name in names if name in os.environ}
    root = Path(request['root'])
    fake = root / 'fake-bin'
    fake.mkdir(exist_ok=True)
    (fake / 'claude.cmd').write_text('@echo off\r\necho Real Claude is disabled in this test run 1>&2\r\nexit /b 97\r\n', encoding='ascii')
    path, removed = without_claude(env.pop('Path', env.get('PATH', '')))
    entries = [str(fake), str(Path(request['node']).parent)]
    interpreter = interpreter_directory()
    if interpreter:
        entries.append(interpreter)
    else:
        removed += 1
    entries.append(path)
    env['PATH'] = os.pathsep.join(entries)
    env.update({'WINDOWS_CHECK_CLAUDE_DIRS_REMOVED': str(removed), 'WINDOWS_CHECK_LOCAL': 'true', 'WINDOWS_CHECK_LANE': request['lane'], 'RUNNER_TEMP': str(temporary),
                'WINDOWS_CHECK_ROOT_CONCURRENCY': '6', 'WINDOWS_CHECK_RENDERER_CONCURRENCY': '3'})
    if request['files']:
        env['WINDOWS_CHECK_TEST_FILES'] = '\n'.join(request['files'])
    if request['mirror']:
        env['ELECTRON_MIRROR'] = request['mirror']
    downloads = PureWindowsPath(load_native().TEST_DIRECTORY, 'download-cache')
    env.update({'electron_config_cache': str(downloads / 'electron'), 'npm_config_cache': str(downloads / 'npm')})
    return env


def start_msys_guard(root, env):
    control = root / 'windows-check-results/control'
    temporary = root / 'msys-tmp'
    temporary.mkdir()
    candidates = [Path(os.environ.get(name, fallback)) / 'Git/bin/bash.exe' for name, fallback in [
        ('ProgramFiles', 'C:/Program Files'), ('ProgramFiles(x86)', 'C:/Program Files (x86)')]]
    bash = next((path for path in candidates if path.is_file()), None)
    if bash is None:
        raise RuntimeError('Git Bash is required for the Windows lane')
    guard_env = {**env, 'TEMP': str(temporary), 'TMP': str(temporary),
                 'PATH': str(bash.parent.parent / 'usr/bin') + os.pathsep + env['PATH']}
    output = control / 'msys-tmp.stdout.log'
    with output.open('wb') as stdout, (control / 'msys-tmp.stderr.log').open('wb') as stderr:
        process = subprocess.Popen([str(bash), '--noprofile', '--norc', '-c', 'cygpath -w /tmp || exit; IFS= read -r _'],
                                   cwd=root, env=guard_env, stdin=subprocess.PIPE, stdout=stdout, stderr=stderr)
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        data = output.read_bytes()
        if b'\n' in data:
            break
        if process.poll() is not None:
            raise RuntimeError('Git Bash /tmp guard exited before reporting its directory')
        time.sleep(0.05)
    else:
        raise RuntimeError('Git Bash /tmp guard did not report its directory')
    actual = data.splitlines()[0].decode('utf-8').strip()
    exists = bool(actual) and Path(actual).is_dir()
    result = {'phase': 'msys-tmp', 'lane': env['WINDOWS_CHECK_LANE'], 'ok': exists, 'requested': str(temporary), 'actual': actual, 'exists': exists,
              'matches': os.path.normcase(os.path.normpath(actual)) == os.path.normcase(os.path.normpath(str(temporary)))}
    save(control / 'msys-tmp.json', result)
    if not exists:
        raise RuntimeError('Git Bash /tmp directory does not exist: ' + actual)
    if process.poll() is not None:
        raise RuntimeError('Git Bash /tmp guard exited after reporting its directory')
    return process


def validate_request(request, test_directory):
    run_id = request['runId']
    root = PureWindowsPath(request['root'])
    directory = PureWindowsPath(request['directory'])
    if not valid_run_id(run_id) or root != directory / 'runs' / run_id:
        raise ValueError('Run root is not bound to this exact run ID')
    if not directory.is_absolute() or not directory.is_relative_to(PureWindowsPath(test_directory)):
        raise ValueError('Persistent directory must remain below D:\\mousecrew-test')
    if request.get('exec'):
        script_name = request.get('scriptFile') or ''
        if not re.fullmatch(r'(exec-script\\)?[A-Za-z0-9_.-]+', script_name) or PureWindowsPath(script_name).suffix.lower() not in ['.ps1', '.py']:
            raise ValueError('Invalid exec script file name')
        if not isinstance(request.get('limitSeconds'), (int, float)) or request['limitSeconds'] < 1:
            raise ValueError('exec requires a positive limitSeconds')
    elif request['lane'] not in ['backend', 'full']:
        raise ValueError('Invalid lane')
    if request['waitSeconds'] < 0:
        raise ValueError('Invalid lock wait duration')
    return Path(request['root']), Path(request['directory'])


def acquire(native, module, request, root, directory, deadline):
    lock = directory / 'run.lock'
    own = {**native.process(os.getpid()), 'runId': request['runId'], 'startedAt': module.utc_now(),
           'user': os.environ.get('USERNAME', 'current-user'), 'job': control_job()}
    owner = root / 'lock-owner.json'
    save(owner, own)
    while True:
        try:
            os.link(owner, lock)
            return lock, own
        except FileExistsError:
            old = read(lock)
            if not valid_run_id(old['runId']) or not isinstance(old['created100ns'], str):
                raise RuntimeError('Invalid lock identity; refusing to delete it')
            process = native.process(old['pid'])
            active = process and process['active'] and process['created100ns'] == old['created100ns']
            active_jobs = any(native.job_pids(job_name(old['runId'], phase)) for phase in ['renderer-tests', 'bootstrap'])
            if not active and not active_jobs:
                stale = directory / 'runs' / old['runId']
                _, reparses = native.root_facts(stale, module.TEST_DIRECTORY)
                if reparses:
                    raise RuntimeError('Stale run cleanup crosses a reparse point')
                if stale != root and stale.exists():
                    shutil.rmtree(extended(stale), onexc=writable)
                if read(lock) != old:
                    continue
                lock.unlink()
                continue
            print(f"Busy: {old['user']} started {old['startedAt']}; run {old['runId']}", flush=True)
            if stop_requested():
                raise StopRequested('stop requested while queued for the run lock')
            if time.monotonic() >= deadline:
                raise RuntimeError('Single-run lock is occupied; this run did not start')
            time.sleep(1)


def clone(request, root, control):
    repo = root / 'repo'
    commands = [['git', 'init', '--quiet', str(repo)],
                ['git', '-C', str(repo), 'fetch', '--no-tags', str(root / 'candidate.bundle'), request['reference']],
                ['git', '-C', str(repo), 'checkout', '--quiet', '--detach', request['commit']]]
    env = environment(request, root)
    env.update({'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_CONFIG_NOSYSTEM': '1'})
    with (control / 'git.log').open('wb') as log:
        for command in commands:
            subprocess.run(command, env=env, stdout=log, stderr=log, stdin=subprocess.DEVNULL, timeout=180, check=True)
    actual = subprocess.check_output(['git', '-C', str(repo), 'rev-parse', 'HEAD'], text=True).strip()
    if actual != request['commit']:
        raise RuntimeError('Bundle checkout does not match the requested commit')
    return repo


def name_changes(before, after):
    return {'added': sorted(set(after) - set(before)), 'removed': sorted(set(before) - set(after))}


def profile_result(before, after):
    directories = []
    for old, new in zip(before['directories'], after['directories']):
        directories.append({'path': old['path'], 'before': len(old['names']), 'after': len(new['names']),
                            'sameNames': old == new, **name_changes(old['names'], new['names'])})
    return {'directories': directories, 'registry': {'before': len(before['registry']), 'after': len(after['registry']),
            'sameNames': before['registry'] == after['registry'], **name_changes(before['registry'], after['registry'])},
            'disksBefore': before['disks'], 'disksAfter': after['disks']}


def worker(config):
    module = load_native()
    native = module.WindowsNative()
    request = config['request']
    root, _ = validate_request(request, module.TEST_DIRECTORY)
    phase = config['phase']
    repo = root / 'repo'
    control = root / 'windows-check-results/control'
    global control_dir
    control_dir = control
    env = environment(request, root)
    before = None
    result = {'exitCode': 1, 'seconds': 0}
    try:
        before = native.profile_snapshot()
        if phase['phase'] == 'renderer-tests':
            identity = native.identity()
            save(control / 'interactive-identity.json', identity)
        privileges = native.drop_backup_privileges()
        save(control / (phase['phase'] + '-privileges.json'), privileges)
        if privileges['failure']:
            raise RuntimeError(privileges['failure'])
        if stop_requested(control):
            result.update({'exitCode': 0, 'stopped': True, 'note': 'stop requested before the phase job was created; no tests were started'})
            return result['exitCode']
        seconds = phase['seconds'] + phase.get('prepare', {}).get('seconds', 0) + 30
        result = native.run_command(job_name(request['runId'], phase['phase']),
                                    [request['node'], str(repo / 'scripts/windows-check/run.cjs'), phase['phase']],
                                    repo, env, seconds, control / phase['phase'],
                                    stop_file=control / 'stop-request.json')
    except BaseException as error:
        result.update({'exitCode': 1, 'error': str(error), 'errorType': type(error).__name__})
    finally:
        try:
            if before is not None:
                save(control / (phase['phase'] + '-profile.json'), profile_result(before, native.profile_snapshot()))
        except BaseException as error:
            result.update({'exitCode': 1, 'cleanupError': str(error)})
        save(control / (phase['phase'] + '-worker.json'), result)
    return result['exitCode']


def phase_run(native, request, root, phase, guard):
    control = root / 'windows-check-results/control'
    config = control / (phase['phase'] + '-request.json')
    save(config, {'request': request, 'phase': phase})
    command = [sys.executable, '-B', '-X', 'utf8', '-I', str(root / 'repo/scripts/windows-check/local-windows.py'), '--phase-worker', str(config)]
    limit = phase['seconds'] + phase.get('prepare', {}).get('seconds', 0)
    seconds = limit + 60
    started = time.monotonic()
    job = job_name(request['runId'], phase['phase'])
    handle = None
    process = None

    def grab_handle():
        nonlocal handle
        if handle is None:
            handle = native.job_open(job, 12)

    def end_phase(stopped):
        return measure_and_write(native, control, phase['phase'], job, handle, stopped, process)

    if phase['phase'] == 'renderer-tests':
        identity = native.identity()
        name = 'mousecrew-windows-' + request['runId'] + '-renderer'
        stopped = False
        with native.task(name, identity['sshName'], identity['consoleSession'], command[0], subprocess.list2cmdline(command[1:]), root / 'repo', limit) as receipt:
            save(control / 'interactive-task.json', receipt)
            result = control / 'renderer-tests-worker.json'
            while not result.exists():
                grab_handle()
                if stop_requested(control):
                    stopped = True
                    break
                if guard.poll() is not None:
                    raise RuntimeError('Git Bash /tmp guard exited before the lane finished')
                if time.monotonic() - started >= seconds:
                    native.job_pids(job, terminate=True)
                    raise RuntimeError('Interactive phase worker exceeded its outer cleanup deadline')
                time.sleep(0.25)
        measurement = end_phase(stopped)
    else:
        stopped = False
        with (control / (phase['phase'] + '-controller.log')).open('wb') as log:
            process = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
            deadline = time.monotonic() + seconds
            while process.poll() is None:
                grab_handle()
                if stop_requested(control):
                    stopped = True
                    break
                if guard.poll() is not None:
                    raise RuntimeError('Git Bash /tmp guard exited before the lane finished')
                if time.monotonic() >= deadline:
                    native.job_pids(job, terminate=True)
                    process.wait(timeout=15)
                    raise RuntimeError('Phase worker exceeded its outer cleanup deadline')
                time.sleep(0.25)
        measurement = end_phase(stopped)
    worker = control / (phase['phase'] + '-worker.json')
    if not worker.exists() and stopped and not measurement.get('jobTerminated'):
        # Job 被终止过不到这里（上面跳过了）。到这里是 worker 还没被收掉：它可能还在起、还没建段 Job。
        # 等到三样之一，之前不往下走（往下走就是删根放锁，把它留在删掉的根里）：worker 自己写下结果；
        # 段 Job 出现——拿住整段收掉、量两次，不再等结果；这段原来的外层时限——走报错路
        deadline = started + seconds
        while not worker.exists():
            grab_handle()
            if handle is not None:
                measurement = measure_and_write(native, control, phase['phase'], job, handle, True, process)
                break
            if process is not None and process.poll() is not None:
                break
            if guard.poll() is not None:
                raise RuntimeError('Git Bash /tmp guard exited before the lane finished')
            if time.monotonic() >= deadline:
                native.job_pids(job, terminate=True)
                if process is not None:
                    raise RuntimeError('Phase worker exceeded its outer cleanup deadline')
                raise RuntimeError('Interactive phase worker exceeded its outer cleanup deadline')
            time.sleep(0.5)
    if not worker.exists():
        if stopped:
            if measurement.get('jobTerminated'):
                save(worker, {'exitCode': None, 'stopped': True,
                              'error': 'worker was a member of the phase job and was terminated with it before writing its result; no result exists to report'})
            else:
                save(worker, {'exitCode': None, 'stopped': True, 'error': 'worker did not write its result before the wait expired; '
                              'it was NOT claimed killed: ' + ('phase job was terminated' if measurement.get('acquired') else 'phase job was never created, worker was left to finish its startup')})
        elif process is not None:
            raise RuntimeError(f"{phase['phase']} worker exited 0x{process.returncode & 0xFFFFFFFF:08X} without writing {worker.name}; "
                               f"its output is in {phase['phase']}-controller.log")
        else:
            raise RuntimeError(f"{phase['phase']} worker exited without writing {worker.name}")
    result = read(worker)
    if stopped:
        result['stopped'] = True
        save(worker, result)
        raise StopRequested('stop requested during ' + phase['phase'])
    return result


def measure_and_write(native, control, phase_name, job, handle, stopped, worker_process=None):
    if handle is None:
        note = 'phase Job was never opened by the coordinator'
        if stopped:
            note = ('stop arrived before the phase job existed; the worker recognizes the stop file itself during startup and inside '
                    'run_command, and the coordinator neither terminates nor claims it killed')
        measurement = {'acquired': False, 'note': note, 'first': None, 'second': None,
                       'firstCount': None, 'finalCount': None, 'stopped': stopped}
    else:
        first = native.job_measure(handle)
        terminated = False
        if stopped or first:
            native.job_terminate(handle)
            terminated = True
        if worker_process is not None and worker_process.poll() is None:
            worker_process.wait(timeout=30)
        if terminated:
            deadline = time.monotonic() + 15
            second = first
            while second and time.monotonic() < deadline:
                time.sleep(0.25)
                second = native.job_measure(handle)
        else:
            second = []
        measurement = {'acquired': True, 'first': first, 'second': second,
                       'firstCount': len(first), 'finalCount': len(second), 'stopped': stopped,
                       'jobTerminated': terminated}
        native.job_close(handle)
    measurement['remainingProcesses'] = measurement['finalCount']
    save(control / (phase_name + '-job-final.json'), measurement)
    return measurement


INSTALL_PHASES = ('install-root', 'install-desktop')


def dependency_digest(repo, node, version, phases):
    digest = hashlib.sha256()

    def add(data):
        digest.update(len(data).to_bytes(8, 'big'))
        digest.update(data)

    for path in [repo / 'package-lock.json', repo / 'desktop/package-lock.json']:
        add(path.read_bytes())
    add(version.encode())
    places = [('repo', Path(repo)), ('node', Path(node).parent)]

    def portable(name, value):
        target = Path(value)
        if not target.is_absolute():
            return value
        for label, base in places:
            if target.is_relative_to(base):
                if label == 'repo' and target.is_file():
                    add(target.read_bytes())
                return label + ':' + target.relative_to(base).as_posix()
        raise RuntimeError(f'{name} names {value}, outside the repo and the Node directory; the dependency cache key would change every run')

    for phase in phases:
        name = phase['phase']
        if name in INSTALL_PHASES:
            add(json.dumps([name, portable(name, phase['command']), [portable(name, arg) for arg in phase['args']], portable(name, phase['cwd'])]).encode())
    return digest.hexdigest()


def run(request):
    if sys.version_info < (3, 13):
        raise RuntimeError('Windows run requires Python 3.13 or newer; this is ' + '.'.join(map(str, sys.version_info[:2])))
    module = load_native()
    native = module.WindowsNative()
    root, directory = validate_request(request, module.TEST_DIRECTORY)
    control = root / 'windows-check-results/control'
    lock, identity = None, None
    before = None
    job_created = False
    name_control = control_job()
    deadline = time.monotonic() + request['waitSeconds']
    try:
        control.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(root / 'root-acl.json', control / 'root-acl.json')
        global control_dir
        control_dir = control
        claim_control(native, deadline, Path(module.TEST_DIRECTORY, 'control-queue'))
        job_created = True
        lock, identity = acquire(native, module, request, root, directory, deadline)
        before = native.profile_snapshot()
        env = environment(request, root)
        guard = start_msys_guard(root, env)
        repo = clone(request, root, control)
        env = environment(request, root)
        removed = int(env['WINDOWS_CHECK_CLAUDE_DIRS_REMOVED'])
        print(f'PATH: removed {removed} directories holding a Claude launcher', flush=True)
        expected = re.findall(r"node-version:\s*['\"]?(\d+\.\d+\.\d+)", (repo / '.github/workflows/windows-check.yml').read_text(encoding='utf-8'))
        version = subprocess.check_output([request['node'], '--version'], text=True, timeout=15).strip()
        if len(expected) != 1 or version != 'v' + expected[0]:
            raise RuntimeError('Portable Node version does not match the authoritative workflow')
        runner = str(repo / 'scripts/windows-check/run.cjs')
        planned = subprocess.run([request['node'], runner, '--plan'], env=env, cwd=repo, capture_output=True, text=True, timeout=15)
        if planned.returncode:
            raise RuntimeError(f'run.cjs --plan exited {planned.returncode}: {planned.stderr.strip()}')
        plan = json.loads(planned.stdout)
        phases = plan['phases']
        save(control / 'plan.json', plan)
        save(control / 'identity.json', {'commit': request['commit'], 'node': version, 'runId': request['runId'], 'rootConcurrency': 6, 'rendererConcurrency': 3, 'claudeDirsRemoved': removed,
                                        'python': {'directory': interpreter_directory(), 'version': '%d.%d.%d' % sys.version_info[:3]}})
        cache = Path(module.TEST_DIRECTORY, 'dep-cache', dependency_digest(repo, request['node'], version, phases))
        receipt = cache / 'installed.json'
        reused = read(receipt) if receipt.exists() else None
        if reused:
            for source, target in [(cache / 'root', repo / 'node_modules'), (cache / 'desktop', repo / 'desktop/node_modules')]:
                shutil.copytree(source, target)
        installations = []
        stopped = None
        for phase in phases:
            if guard.poll() is not None:
                raise RuntimeError('Git Bash /tmp guard exited before the lane finished')
            if stop_requested(control):
                stopped = {'at': module.utc_now(), 'phase': None, 'note': 'stop requested before the next phase started'}
                break
            name = phase['phase']
            if name in ['install-root', 'install-desktop'] and reused:
                save(root / 'windows-check-results' / name / 'summary.json', {'phase': name, 'skipped': True, 'reusedRun': reused['runId']})
                continue
            try:
                result = phase_run(native, request, root, phase, guard)
            except StopRequested:
                stopped = {'at': module.utc_now(), 'phase': name, 'note': 'stop requested during this phase'}
                break
            print(f"{name}: exit {result['exitCode']}, {result['seconds']}s", flush=True)
            if name in ['install-root', 'install-desktop']:
                summary = read(root / 'windows-check-results' / name / 'summary.json')
                installations.append(summary['ok'])
                if len(installations) == 2 and all(installations):
                    cache.mkdir(parents=True, exist_ok=True)
                    for source, target in [(repo / 'node_modules', cache / 'root'), (repo / 'desktop/node_modules', cache / 'desktop')]:
                        if target.exists():
                            shutil.rmtree(target)
                        shutil.copytree(source, target)
                    save(receipt, {'runId': request['runId']})
        if guard.poll() is not None:
            raise RuntimeError('Git Bash /tmp guard exited before the lane finished')
        result = subprocess.run([request['node'], runner, 'summary'], env=env, cwd=repo, stdin=subprocess.DEVNULL, timeout=30)
        if stopped is not None:
            save(control / 'stopped.json', {**stopped, 'phases': [phase['phase'] for phase in phases]})
            print('Stopped by request at ' + stopped['at'] + (' during ' + stopped['phase'] if stopped['phase'] else ' between phases'), flush=True)
            return 0
        return result.returncode
    except StopRequested as error:
        save(control / 'stopped.json', {'at': module.utc_now(), 'phase': None, 'note': str(error)})
        print('Stopped by request before the lane started: ' + str(error), flush=True)
    except BaseException as error:
        save(control / 'error.json', describe(error))
        raise
    finally:
        name = 'mousecrew-windows-' + request['runId'] + '-renderer'
        try:
            native.wait_job_empty(job_name(request['runId'], 'renderer-tests'), terminate=True)
            native.remove_task(name)
            if job_created:
                native.stop_children(name_control)
        except BaseException as error:
            save(control / 'cleanup-error.json', describe(error))
            raise
        try:
            repo = root / 'repo'
            status = subprocess.check_output(['git', '-C', str(repo), 'status', '--porcelain'], text=True, timeout=30) if repo.exists() else None
            summary = root / 'windows-check-results/summary/run-summary.json'
            if repo.exists() and not summary.exists():
                subprocess.run([request['node'], str(repo / 'scripts/windows-check/run.cjs'), 'summary'], env=environment(request, root), cwd=repo, stdin=subprocess.DEVNULL, timeout=30)
            guard_summary = control / 'msys-tmp.json'
            if guard_summary.exists():
                results = read(summary) if summary.exists() else []
                save(summary, [*results, read(guard_summary)])
            save(control / 'cleanup.json', {'remainingChildren': 0, 'gitStatusClean': None if status is None else status == ''})
        finally:
            try:
                _, reparses = native.root_facts(root, module.TEST_DIRECTORY)
                if reparses:
                    print('Run root cleanup left: run root crosses a reparse point at ' + ', '.join(reparses), file=sys.stderr, flush=True)
                else:
                    failures = prune(root)
                    if failures:
                        print('Run root cleanup left: ' + '; '.join(failures), file=sys.stderr, flush=True)
                        try:
                            save(control / 'prune.json', {'failures': failures})
                        except OSError:
                            pass
                if before is not None:
                    save(control / 'profile.json', profile_result(before, native.profile_snapshot()))
            finally:
                if lock is not None:
                    if read(lock) != identity:
                        raise RuntimeError('Lock identity changed; refusing to remove it')
                    lock.unlink()


def stray_processes(native, root, exclude):
    needle = str(root).lower().replace("'", "''")
    # 查不到进程时 PowerShell 空输出（不是坏答复）：查询先拢成数组再序列化，空表也打印 JSON；
    # 读坏（半截 JSON、乱码）照样抛，收信人按读坏记 strayScanError，不当「没有」。
    script = ("$n='" + needle + "';$rows=@(Get-CimInstance Win32_Process | Where-Object { "
              "(($_.CommandLine -and $_.CommandLine.ToLower().Contains($n)) -or "
              "($_.ExecutablePath -and $_.ExecutablePath.ToLower().Contains($n))) -and "
              "$_.ProcessId -ne " + str(os.getpid()) + " } | "
              "Select-Object ProcessId,CommandLine);if($rows.Count -eq 0){'[]'}else{ConvertTo-Json -InputObject $rows -Compress}")
    try:
        rows = native.powershell_json(script)
    except json.JSONDecodeError:
        raise RuntimeError('stray-process scan returned unreadable output')
    if isinstance(rows, dict):
        rows = [rows]
    found = []
    for row in rows or []:
        pid = row.get('ProcessId')
        if pid in exclude:
            continue
        process = native.process(pid)
        if not (process and process['active']):
            continue
        found.append({'pid': pid, 'cmd': str(row.get('CommandLine') or '')[:240]})
    return found


def exec_run(request):
    if sys.version_info < (3, 13):
        raise RuntimeError('Windows exec requires Python 3.13 or newer; this is ' + '.'.join(map(str, sys.version_info[:2])))
    module = load_native()
    native = module.WindowsNative()
    root, directory = validate_request(request, module.TEST_DIRECTORY)
    control = root / 'windows-check-results' / 'control'
    results = control / 'exec-output'
    lock, identity = None, None
    job_created = False
    deadline = time.monotonic() + request['waitSeconds']
    try:
        control.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(root / 'root-acl.json', control / 'root-acl.json')
        results.mkdir(parents=True, exist_ok=True)
        global control_dir
        control_dir = control
        short = request['limitSeconds'] <= 300
        claim_control(native, deadline, Path(module.TEST_DIRECTORY, 'control-queue'), short=short)
        job_created = True
        lock, identity = acquire(native, module, request, root, directory, deadline)
        save(control / 'exec-request.json', {'scriptFile': request['scriptFile'], 'limitSeconds': request['limitSeconds'], 'short': short, 'commit': request.get('commit')})
        env = environment(request, root)
        if request.get('commit'):
            env['MOUSECREW_EXEC_REPO'] = str(clone(request, root, control))
        work = root / 'exec-work'
        work.mkdir(exist_ok=True)
        env['MOUSECREW_EXEC_RESULT_DIR'] = str(results)
        relative = PureWindowsPath(request['scriptFile'])
        if relative.is_absolute() or '..' in relative.parts:
            raise ValueError('exec script path escapes the run root')
        script = root.joinpath(*relative.parts)
        if script.suffix.lower() == '.ps1':
            command = [native.powershell, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(script)]
        else:
            command = [sys.executable, '-B', '-X', 'utf8', '-I', str(script)]
        save(control / 'plan.json', {'lane': 'exec', 'phases': [{'phase': 'exec', 'seconds': request['limitSeconds']}]})
        save(control / 'identity.json', {'runId': request['runId'], 'exec': True, 'scriptFile': request['scriptFile']})
        privileges = native.drop_backup_privileges()
        save(control / 'exec-privileges.json', privileges)
        if privileges['failure']:
            raise RuntimeError(privileges['failure'])
        stopped = False
        if stop_requested(control):
            stopped = True
            receipt = {'exitCode': None, 'seconds': 0, 'timedOut': False, 'stopped': True, 'note': 'stop requested before the exec job was created; the script never ran'}
        else:
            receipt = native.run_command(job_name(request['runId'], 'exec'), command, work, env, request['limitSeconds'], results,
                                         stop_file=control / 'stop-request.json')
            stopped = bool(receipt.get('stopped'))
        try:
            receipt['strayProcesses'] = stray_processes(native, root, set())
        except BaseException as error:
            receipt['strayScanError'] = str(error)[:200]
        save(control / 'exec-output.json', receipt)
        save(root / 'windows-check-results' / 'summary' / 'run-summary.json',
             [{'phase': 'exec', 'lane': 'exec', 'ok': receipt.get('exitCode') == 0 and not receipt.get('timedOut'), 'exec': True}])
        if receipt.get('strayProcesses'):
            print('Processes outside the job still alive below this run root: ' +
                  '; '.join(str(row['pid']) for row in receipt['strayProcesses']), flush=True)
        if stopped:
            save(control / 'stopped.json', {'at': module.utc_now(), 'note': 'exec stopped by request'})
        return 0
    except StopRequested as error:
        save(control / 'stopped.json', {'at': module.utc_now(), 'note': str(error)})
        print('Stopped by request before exec started: ' + str(error), flush=True)
    except BaseException as error:
        save(control / 'error.json', describe(error))
        raise
    finally:
        try:
            if job_created:
                native.stop_children(control_job())
        except BaseException as error:
            save(control / 'cleanup-error.json', describe(error))
            raise
        try:
            save(control / 'cleanup.json', {'exec': True})
        finally:
            try:
                _, reparses = native.root_facts(root, module.TEST_DIRECTORY)
                if reparses:
                    print('Run root cleanup left: run root crosses a reparse point at ' + ', '.join(reparses), file=sys.stderr, flush=True)
                else:
                    failures = prune(root)
                    if failures:
                        print('Run root cleanup left: ' + '; '.join(failures), file=sys.stderr, flush=True)
                        try:
                            save(control / 'prune.json', {'failures': failures})
                        except OSError:
                            pass
            finally:
                if lock is not None:
                    if read(lock) != identity:
                        raise RuntimeError('Lock identity changed; refusing to remove it')
                    lock.unlink()


class Console:
    def __init__(self, control, descriptors):
        self.control = control
        self.descriptors = descriptors
        self.diverted = False

    def divert(self):
        if self.diverted:
            return False
        self.control.mkdir(parents=True, exist_ok=True)
        log = os.open(self.control / 'console.log', os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, 'O_BINARY', 0))
        try:
            # 换的是 1、2 号描述符本身：之后起的子进程（run.cjs summary）跟着写进日志；Windows 的 CRT dup2 同时改掉进程的标准句柄。
            for descriptor in self.descriptors:
                os.dup2(log, descriptor)
        finally:
            os.close(log)
        self.diverted = True
        return True


class ConsoleWriter(io.RawIOBase):
    # Mac 那头断了以后，Windows 上写 ssh 留下的管道报 OSError [Errno 22]，不是 BrokenPipeError。
    # 守在真往描述符写字节的这一层：上面的缓冲层写失败时会把手上那段丢掉，只有这一层失败时还拿着没写出去的那几个字节。
    def __init__(self, raw, console):
        super().__init__()
        self.raw = raw
        self.console = console

    def writable(self):
        return True

    def fileno(self):
        return self.raw.fileno()

    def isatty(self):
        return self.raw.isatty()

    def write(self, data):
        try:
            return self.raw.write(data)
        except OSError:
            if not self.console.divert():
                raise
            return self.raw.write(data)


def guarded(stream, console):
    stream.flush()
    # newline 不传：按本机换行写，和解释器自己建标准输出时一样（Windows 译成 \r\n，别处不译）。
    return io.TextIOWrapper(io.BufferedWriter(ConsoleWriter(stream.buffer.raw, console)), encoding=stream.encoding, errors=stream.errors, line_buffering=stream.line_buffering, write_through=stream.write_through)


def guard_console(control):
    console = Console(control, [sys.stdout.fileno(), sys.stderr.fileno()])
    sys.stdout = guarded(sys.stdout, console)
    sys.stderr = guarded(sys.stderr, console)


def main():
    parser = argparse.ArgumentParser(description='Windows lane coordinator used by local-mac.py. The Mac bootstrap creates one fresh root with the C016 ACL before this starts. One machine-wide control Job admits a single coordinator across all persistent directories; each directory lock records PID plus exact 100ns birth string for its stale-run ownership. Installed dependencies are kept once per digest of both lockfiles, the actual workflow Node version, and what the two install phases run (their planned command, arguments and directory with repo and Node paths made relative, plus the repo scripts they name; not their time limits) in D:\\mousecrew-test\\dep-cache, shared across directories because the control Job admits one coordinator at a time; nothing deletes it. The two install phases keep npm and Electron downloads in D:\\mousecrew-test\\download-cache across runs and directories; nothing deletes it. Jobs are below-normal and kill-on-close; only renderer tests use a passwordless limited interactive task. Its ExecutionTimeLimit is the plan phase plus prepare limit; EndBoundary adds 60 seconds, DeleteExpiredTaskAfter is PT0S. Normal cleanup is by the parent; after SSH interruption Task Scheduler expires it (more than 10 minutes past EndBoundary requires a report). All phase commands/limits come from run.cjs --plan; HOME/AppData/Claude paths are isolated by run.cjs. Results stay at <run-root>/windows-check-results; local-mac.py fetch retrieves disconnected runs. Every phase worker first removes SeBackupPrivilege and SeRestorePrivilege from its own token and reads them back for itself and for a probe child before the phase command starts; a privilege still enabled or a failed readback stops that phase and is written to <phase>-privileges.json.')
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--request', type=Path, help='bootstrap request below D:\\mousecrew-test; normally call the Mac entry instead')
    group.add_argument('--exec-request', type=Path, help='diagnostic-exec request below D:\\mousecrew-test; normally call the Mac entry instead')
    group.add_argument('--phase-worker', type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if os.name != 'nt':
        parser.error('Lane execution requires Windows; use local-mac.py on Mac')
    path = args.request or args.exec_request or args.phase_worker
    if not PureWindowsPath(path).is_relative_to(PureWindowsPath(load_native().TEST_DIRECTORY)):
        parser.error('Request must remain below D:\\mousecrew-test')
    _, reparses = load_native().WindowsNative().root_facts(path, load_native().TEST_DIRECTORY)
    if reparses:
        parser.error('Request crosses a symlink or reparse point')
    if not args.phase_worker:
        guard_console(path.parent / 'windows-check-results' / 'control')
    def interrupted(signum, frame):
        raise KeyboardInterrupt('Runner interrupted')
    signal.signal(signal.SIGTERM, interrupted)
    try:
        if args.phase_worker:
            return worker(read(path))
        if args.exec_request:
            return exec_run(read(path))
        return run(read(path))
    except BaseException as error:
        print(f'{type(error).__name__}: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
