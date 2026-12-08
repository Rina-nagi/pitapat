import base64
import ctypes
from ctypes import wintypes as w
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import json
import ntpath
import os
from pathlib import Path, PureWindowsPath
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET


TEST_DIRECTORY = r'D:\mousecrew-test'
TASK_EXPIRY_MARGIN_SECONDS = 60

PRIVILEGE_NAMES = ['SeBackupPrivilege', 'SeRestorePrivilege']
SE_PRIVILEGE_ENABLED = 0x00000002
SE_PRIVILEGE_REMOVED = 0x00000004
TOKEN_QUERY = 0x0008
TOKEN_ADJUST_PRIVILEGES = 0x0020
ERROR_NOT_ALL_ASSIGNED = 1300


class Luid(ctypes.Structure):
    _fields_ = [('LowPart', w.DWORD), ('HighPart', ctypes.c_long)]


class TokenPrivilegeEntry(ctypes.Structure):
    _fields_ = [('Luid', Luid), ('Attributes', w.DWORD)]


class TokenPrivileges(ctypes.Structure):
    _fields_ = [('PrivilegeCount', w.DWORD), ('Privileges', TokenPrivilegeEntry * len(PRIVILEGE_NAMES))]


def privilege_state(before_present, attributes):
    if attributes is None:
        return '拿掉了' if before_present else '令牌里本来没有'
    return '开着' if attributes & SE_PRIVILEGE_ENABLED else '关着'


def check_work_root(root, test_directory, exists, reparse_points):
    target = PureWindowsPath(ntpath.normpath(root))
    parent = PureWindowsPath(ntpath.normpath(test_directory))
    if exists:
        raise ValueError('Work root already exists; no permissions were changed')
    if not target.is_absolute() or target == parent or not target.is_relative_to(parent):
        raise ValueError('Work root must be below the test directory')
    if reparse_points:
        raise ValueError('Work root crosses a symlink or reparse point')
    return str(target)


def task_policy(name, user):
    if not re.fullmatch(r'mousecrew-windows-(?:[0-9a-f]{32}|[a-z0-9]{1,16})-renderer', name):
        raise ValueError('Invalid complete task name')
    if not user:
        raise ValueError('Interactive task requires the current user')
    return {'name': name, 'user': user, 'logonType': 3, 'runLevel': 0, 'password': None}


def task_definition(policy, executable, arguments, cwd, seconds, started_at):
    task = ET.Element('Task', {'version': '1.2', 'xmlns': 'http://schemas.microsoft.com/windows/2004/02/mit/task'})
    fields = {
        'RegistrationInfo/Description': policy['name'],
        'Triggers/TimeTrigger/StartBoundary': (started_at - timedelta(minutes=1)).isoformat(timespec='seconds'),
        'Triggers/TimeTrigger/EndBoundary': (started_at + timedelta(seconds=seconds + TASK_EXPIRY_MARGIN_SECONDS)).isoformat(timespec='seconds'),
        'Triggers/TimeTrigger/Enabled': 'true',
        'Principals/Principal/UserId': policy['user'],
        'Principals/Principal/LogonType': {3: 'InteractiveToken'}[policy['logonType']],
        'Principals/Principal/RunLevel': {0: 'LeastPrivilege', 1: 'HighestAvailable'}[policy['runLevel']],
        'Settings/MultipleInstancesPolicy': 'IgnoreNew',
        'Settings/DisallowStartIfOnBatteries': 'false',
        'Settings/StopIfGoingOnBatteries': 'false',
        'Settings/StartWhenAvailable': 'false',
        'Settings/AllowStartOnDemand': 'true',
        'Settings/ExecutionTimeLimit': f'PT{seconds}S',
        'Settings/DeleteExpiredTaskAfter': 'PT0S',
        'Settings/Priority': '7',
        'Actions/Exec/Command': executable,
        'Actions/Exec/Arguments': arguments,
        'Actions/Exec/WorkingDirectory': str(cwd),
    }
    for path, value in fields.items():
        node = task
        for part in path.split('/'):
            child = node.find(part)
            node = ET.SubElement(node, part) if child is None else child
        node.text = value
    task.find('Principals/Principal').set('id', 'current-user')
    task.find('Actions').set('Context', 'current-user')
    return ET.tostring(task, encoding='unicode')


def task_deletions(names, expected):
    task_policy(expected, 'current-user')
    return [name for name in names if name == expected]


def utc_now():
    return datetime.now(timezone.utc).isoformat()


class Limits(ctypes.Structure):
    _fields_ = [('PerProcessUserTimeLimit', ctypes.c_longlong), ('PerJobUserTimeLimit', ctypes.c_longlong), ('LimitFlags', w.DWORD), ('MinimumWorkingSetSize', ctypes.c_size_t), ('MaximumWorkingSetSize', ctypes.c_size_t), ('ActiveProcessLimit', w.DWORD), ('Affinity', ctypes.c_size_t), ('PriorityClass', w.DWORD), ('SchedulingClass', w.DWORD)]


class Counters(ctypes.Structure):
    _fields_ = [(name, ctypes.c_ulonglong) for name in ['ReadOperationCount', 'WriteOperationCount', 'OtherOperationCount', 'ReadTransferCount', 'WriteTransferCount', 'OtherTransferCount']]


class ExtendedLimits(ctypes.Structure):
    _fields_ = [('BasicLimitInformation', Limits), ('IoInfo', Counters), ('ProcessMemoryLimit', ctypes.c_size_t), ('JobMemoryLimit', ctypes.c_size_t), ('PeakProcessMemoryUsed', ctypes.c_size_t), ('PeakJobMemoryUsed', ctypes.c_size_t)]


class WindowsNative:
    def __init__(self):
        if os.name != 'nt':
            raise RuntimeError('Execution requires Windows')
        self.kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        k = self.kernel
        k.OpenProcess.argtypes = [w.DWORD, w.BOOL, w.DWORD]
        k.OpenProcess.restype = w.HANDLE
        k.CloseHandle.argtypes = [w.HANDLE]
        k.GetCurrentProcess.restype = w.HANDLE
        k.GetProcessTimes.argtypes = [w.HANDLE, ctypes.POINTER(w.FILETIME), ctypes.POINTER(w.FILETIME), ctypes.POINTER(w.FILETIME), ctypes.POINTER(w.FILETIME)]
        k.GetExitCodeProcess.argtypes = [w.HANDLE, ctypes.POINTER(w.DWORD)]
        k.CreateJobObjectW.argtypes = [ctypes.c_void_p, w.LPCWSTR]
        k.CreateJobObjectW.restype = w.HANDLE
        k.SetInformationJobObject.argtypes = [w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD]
        k.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
        k.QueryInformationJobObject.argtypes = [w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD, ctypes.c_void_p]
        k.OpenJobObjectW.argtypes = [w.DWORD, w.BOOL, w.LPCWSTR]
        k.OpenJobObjectW.restype = w.HANDLE
        k.TerminateJobObject.argtypes = [w.HANDLE, w.UINT]
        k.IsProcessInJob.argtypes = [w.HANDLE, w.HANDLE, ctypes.POINTER(w.BOOL)]
        k.TerminateProcess.argtypes = [w.HANDLE, w.UINT]
        k.GetPriorityClass.argtypes = [w.HANDLE]
        k.ProcessIdToSessionId.argtypes = [w.DWORD, ctypes.POINTER(w.DWORD)]
        k.WTSGetActiveConsoleSessionId.restype = w.DWORD
        self.job_handles = []
        self.powershell = str(Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe')

    def process(self, pid):
        handle = self.kernel.OpenProcess(0x1000, False, pid)
        if not handle:
            error = ctypes.get_last_error()
            if error in [87, 1168]:
                return None
            raise ctypes.WinError(error)
        try:
            born, ended, system, user = w.FILETIME(), w.FILETIME(), w.FILETIME(), w.FILETIME()
            code = w.DWORD()
            if not self.kernel.GetProcessTimes(handle, ctypes.byref(born), ctypes.byref(ended), ctypes.byref(system), ctypes.byref(user)) or not self.kernel.GetExitCodeProcess(handle, ctypes.byref(code)):
                raise ctypes.WinError(ctypes.get_last_error())
            ticks = (born.dwHighDateTime << 32) | born.dwLowDateTime
            created = datetime(1601, 1, 1, tzinfo=timezone.utc) + timedelta(microseconds=ticks // 10)
            return {'pid': pid, 'created100ns': str(ticks), 'createdAt': created.isoformat(), 'active': code.value == 259}
        finally:
            self.kernel.CloseHandle(handle)

    def create_job(self, name):
        ctypes.set_last_error(0)
        handle = self.kernel.CreateJobObjectW(None, name)
        if not handle:
            raise ctypes.WinError(ctypes.get_last_error())
        if ctypes.get_last_error() == 183:
            self.kernel.CloseHandle(handle)
            return False
        limits = ExtendedLimits()
        limits.BasicLimitInformation.LimitFlags = 0x2020
        limits.BasicLimitInformation.PriorityClass = 0x4000
        if not self.kernel.SetInformationJobObject(handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)) or not self.kernel.AssignProcessToJobObject(handle, self.kernel.GetCurrentProcess()):
            self.kernel.CloseHandle(handle)
            raise ctypes.WinError(ctypes.get_last_error())
        self.job_handles.append(handle)
        return True

    def job_open(self, name, access=4):
        handle = self.kernel.OpenJobObjectW(access, False, name)
        if not handle:
            if ctypes.get_last_error() == 2:
                return None
            raise ctypes.WinError(ctypes.get_last_error())
        return handle

    def job_pids(self, name, terminate=False):
        handle = self.kernel.OpenJobObjectW(12 if terminate else 4, False, name)
        if not handle:
            if ctypes.get_last_error() == 2:
                return []
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            data = ctypes.create_string_buffer(65536)
            if not self.kernel.QueryInformationJobObject(handle, 3, data, len(data), None):
                raise ctypes.WinError(ctypes.get_last_error())
            count = ctypes.c_uint32.from_buffer(data, 4).value
            pids = list((ctypes.c_size_t * count).from_buffer(data, 8))
            if terminate and pids and not self.kernel.TerminateJobObject(handle, 124):
                raise ctypes.WinError(ctypes.get_last_error())
            return pids
        finally:
            self.kernel.CloseHandle(handle)

    def job_processes(self, handle):
        data = ctypes.create_string_buffer(65536)
        if not self.kernel.QueryInformationJobObject(handle, 3, data, len(data), None):
            raise ctypes.WinError(ctypes.get_last_error())
        count = ctypes.c_uint32.from_buffer(data, 4).value
        return list((ctypes.c_size_t * count).from_buffer(data, 8))

    def job_measure(self, handle):
        rows = []
        for pid in self.job_processes(handle):
            info = self.process(pid) or {}
            rows.append({'pid': pid, 'created100ns': info.get('created100ns'), 'createdAt': info.get('createdAt'), 'active': info.get('active')})
        if rows:
            # 列完 Job 到查命令行之间进程全退了，管道是空的，ConvertTo-Json 什么都不打：先拢成数组，空表打 []。
            script = ("$rows=@(Get-CimInstance Win32_Process -Filter 'ProcessId = " + " or ProcessId = ".join(str(row['pid']) for row in rows) + "' | "
                      "Select-Object ProcessId,CommandLine);if($rows.Count -eq 0){'[]'}else{ConvertTo-Json -InputObject $rows -Compress}")
            try:
                found = self.powershell_json(script)
                if isinstance(found, dict):
                    found = [found]
                lines = {row['ProcessId']: row.get('CommandLine') for row in (found or [])}
                for row in rows:
                    row['cmd'] = lines.get(row['pid'])
            except RuntimeError:
                for row in rows:
                    row['cmd'] = None
        return rows

    def job_terminate(self, handle):
        if not self.kernel.TerminateJobObject(handle, 124):
            raise ctypes.WinError(ctypes.get_last_error())

    def job_close(self, handle):
        self.kernel.CloseHandle(handle)

    def wait_job_empty(self, name, terminate=False):
        if terminate:
            self.job_pids(name, terminate=True)
        deadline = time.monotonic() + 15
        while self.job_pids(name):
            if time.monotonic() >= deadline:
                raise RuntimeError('Owned Job still contains a process')
            time.sleep(0.1)
        return {'remainingProcesses': 0}

    def stop_children(self, name):
        handle = self.kernel.OpenJobObjectW(4, False, name)
        if not handle:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            deadline = time.monotonic() + 15
            while True:
                pids = [pid for pid in self.job_pids(name) if pid != os.getpid()]
                if not pids:
                    return {'remainingChildren': 0}
                if time.monotonic() >= deadline:
                    raise RuntimeError('Owned Job still contains children after cleanup')
                for pid in pids:
                    process = self.kernel.OpenProcess(0x1001, False, pid)
                    if not process:
                        if ctypes.get_last_error() in [87, 1168]:
                            continue
                        raise ctypes.WinError(ctypes.get_last_error())
                    try:
                        member = w.BOOL()
                        if not self.kernel.IsProcessInJob(process, handle, ctypes.byref(member)):
                            raise ctypes.WinError(ctypes.get_last_error())
                        if member.value and not self.kernel.TerminateProcess(process, 124):
                            raise ctypes.WinError(ctypes.get_last_error())
                    finally:
                        self.kernel.CloseHandle(process)
                time.sleep(0.1)
        finally:
            self.kernel.CloseHandle(handle)

    def drop_backup_privileges(self):
        library = self._advapi()
        luids = {}
        for name in PRIVILEGE_NAMES:
            luid = Luid()
            if not library.LookupPrivilegeValueW(None, name, ctypes.byref(luid)):
                raise ctypes.WinError(ctypes.get_last_error())
            luids[name] = (luid.LowPart, luid.HighPart)
        token = self._process_token(library, self.kernel.GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY)
        try:
            before = self._token_privileges(library, token)
            state = TokenPrivileges()
            state.PrivilegeCount = len(PRIVILEGE_NAMES)
            for index, name in enumerate(PRIVILEGE_NAMES):
                low, high = luids[name]
                state.Privileges[index].Luid.LowPart = low
                state.Privileges[index].Luid.HighPart = high
                state.Privileges[index].Attributes = SE_PRIVILEGE_REMOVED
            ctypes.set_last_error(0)
            if not library.AdjustTokenPrivileges(token, False, ctypes.byref(state), 0, None, None):
                raise ctypes.WinError(ctypes.get_last_error())
            outcome = ctypes.get_last_error()
            if outcome not in [0, ERROR_NOT_ALL_ASSIGNED]:
                raise ctypes.WinError(outcome)
            after = self._token_privileges(library, token)
        finally:
            self.kernel.CloseHandle(token)
        own = {name: privilege_state(luids[name] in before, after.get(luids[name])) for name in PRIVILEGE_NAMES}
        child, child_pid = self._child_privileges(library, luids, before)
        enabled = [name for name in PRIVILEGE_NAMES if own[name] == '开着' or child[name] == '开着']
        return {'own': own, 'child': child, 'childPid': child_pid, 'notAssigned': outcome == ERROR_NOT_ALL_ASSIGNED,
                'failure': 'still enabled after removal: ' + ', '.join(enabled) if enabled else None}

    def _advapi(self):
        library = ctypes.WinDLL('advapi32', use_last_error=True)
        library.OpenProcessToken.argtypes = [w.HANDLE, w.DWORD, ctypes.POINTER(w.HANDLE)]
        library.OpenProcessToken.restype = w.BOOL
        library.LookupPrivilegeValueW.argtypes = [w.LPCWSTR, w.LPCWSTR, ctypes.POINTER(Luid)]
        library.LookupPrivilegeValueW.restype = w.BOOL
        library.AdjustTokenPrivileges.argtypes = [w.HANDLE, w.BOOL, ctypes.POINTER(TokenPrivileges), w.DWORD, ctypes.c_void_p, ctypes.c_void_p]
        library.AdjustTokenPrivileges.restype = w.BOOL
        library.GetTokenInformation.argtypes = [w.HANDLE, ctypes.c_int, ctypes.c_void_p, w.DWORD, ctypes.POINTER(w.DWORD)]
        library.GetTokenInformation.restype = w.BOOL
        return library

    def _process_token(self, library, process, access):
        token = w.HANDLE()
        if not library.OpenProcessToken(process, access, ctypes.byref(token)):
            raise ctypes.WinError(ctypes.get_last_error())
        return token

    def _token_privileges(self, library, token):
        size = w.DWORD()
        library.GetTokenInformation(token, 3, None, 0, ctypes.byref(size))
        if not size.value:
            raise ctypes.WinError(ctypes.get_last_error())
        buffer = ctypes.create_string_buffer(size.value)
        if not library.GetTokenInformation(token, 3, buffer, size, ctypes.byref(size)):
            raise ctypes.WinError(ctypes.get_last_error())
        count = ctypes.c_uint32.from_buffer(buffer, 0).value
        found = {}
        for index in range(count):
            entry = TokenPrivilegeEntry.from_buffer(buffer, 4 + index * ctypes.sizeof(TokenPrivilegeEntry))
            found[(entry.Luid.LowPart, entry.Luid.HighPart)] = entry.Attributes
        return found

    def _child_privileges(self, library, luids, before):
        probe = subprocess.Popen([sys.executable, '-B', '-I', '-c', 'import sys; sys.stdin.readline()'],
                                 stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            process = self.kernel.OpenProcess(0x1000, False, probe.pid)
            if not process:
                raise ctypes.WinError(ctypes.get_last_error())
            try:
                token = self._process_token(library, process, TOKEN_QUERY)
                try:
                    states = self._token_privileges(library, token)
                finally:
                    self.kernel.CloseHandle(token)
            finally:
                self.kernel.CloseHandle(process)
        finally:
            probe.stdin.close()
            probe.wait(timeout=15)
        return {name: privilege_state(luids[name] in before, states.get(luids[name])) for name in PRIVILEGE_NAMES}, probe.pid

    def run_command(self, name, command, cwd, environment, seconds, logs, stop_file=None):
        if not self.create_job(name):
            raise RuntimeError('Phase Job name already exists')
        session = w.DWORD()
        if not self.kernel.ProcessIdToSessionId(os.getpid(), ctypes.byref(session)):
            raise ctypes.WinError(ctypes.get_last_error())
        metadata = {**self.process(os.getpid()), 'sessionId': session.value, 'priorityClass': self.kernel.GetPriorityClass(self.kernel.GetCurrentProcess()), 'job': name}
        logs = Path(logs)
        logs.mkdir(parents=True, exist_ok=True)
        (logs / 'process.json').write_text(json.dumps(metadata, indent=2), encoding='utf-8')
        started = time.monotonic()
        timed_out = False
        stopped = False
        try:
            with (logs / 'stdout.log').open('wb') as output, (logs / 'stderr.log').open('wb') as error:
                process = subprocess.Popen(command, cwd=cwd, env=environment, stdin=subprocess.DEVNULL, stdout=output, stderr=error)
                deadline = time.monotonic() + seconds
                while process.poll() is None:
                    if stop_file is not None and Path(stop_file).exists():
                        stopped = True
                        break
                    if time.monotonic() >= deadline:
                        timed_out = True
                        break
                    time.sleep(0.5)
                if timed_out or stopped:
                    self.stop_children(name)
                code = process.wait(timeout=15)
        finally:
            cleanup = self.stop_children(name)
            (logs / 'cleanup.json').write_text(json.dumps(cleanup), encoding='utf-8')
        result = {'exitCode': code, 'timedOut': timed_out, 'seconds': round(time.monotonic() - started, 3), **cleanup}
        if stopped:
            result['stopped'] = True
        return result

    def powershell_json(self, script, environment=None):
        prefix = "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);"
        command = [self.powershell, '-NoProfile', '-NonInteractive', '-EncodedCommand', base64.b64encode((prefix + script).encode('utf-16le')).decode()]
        result = subprocess.run(command, env=environment, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
        if result.returncode:
            output = (result.stderr.strip() or result.stdout.strip()).decode('utf-8-sig', errors='replace').strip()
            raise RuntimeError(f'PowerShell exited 0x{result.returncode & 0xFFFFFFFF:08X}: {output or "no output"}')
        return json.loads(result.stdout.decode('utf-8-sig'))

    def root_facts(self, root, test_directory):
        target = Path(root)
        base = Path(test_directory)
        reparses = []
        for path in [target, *target.parents]:
            try:
                if path.lstat().st_file_attributes & 0x400:
                    reparses.append(str(path))
            except FileNotFoundError:
                pass
            if path == base:
                break
        return target.exists(), reparses

    def acl(self, paths):
        encoded = base64.b64encode(json.dumps([str(p) for p in paths]).encode('utf-8')).decode()
        script = "$paths=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + encoded + "')));$rows=@(foreach($path in $paths){$a=[IO.DirectoryInfo]::new($path).GetAccessControl();$raw=[Security.AccessControl.RawSecurityDescriptor]::new($a.GetSecurityDescriptorBinaryForm(),0);$aces=@(foreach($e in $raw.DiscretionaryAcl){[ordered]@{sid=$e.SecurityIdentifier.Value;mask=('0x'+$e.AccessMask.ToString('X8'));flags=[int]$e.AceFlags;type=[string]$e.AceType;inherited=([int]$e.AceFlags -band 16) -ne 0}});[ordered]@{path=$path;owner=$a.GetOwner([Security.Principal.SecurityIdentifier]).Value;sddl=$a.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::All);aces=$aces}});ConvertTo-Json -InputObject $rows -Depth 6 -Compress"
        return self.powershell_json(script)

    def prepare_root(self, root, test_directory):
        exists, reparses = self.root_facts(root, test_directory)
        target = Path(check_work_root(root, test_directory, exists, reparses))
        upper = [target.parent, Path(target.anchor)]
        before = self.acl(upper)
        target.mkdir()
        _, reparses = self.root_facts(target, test_directory)
        if reparses:
            raise ValueError('Work root changed into a reparse point; no permissions were changed')
        quoted = str(target).replace("'", "''")
        script = "$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$p='" + quoted + "';& ($env:SystemRoot+'\\System32\\icacls.exe') $p /grant ('*'+$sid+':(OI)(CI)F') '*S-1-5-32-545:(OI)(CI)RX' '*S-1-15-2-1:(OI)(CI)RX' '*S-1-15-2-2:(OI)(CI)RX' | Out-Null;if($LASTEXITCODE -ne 0){throw 'Root permission grant failed'};[ordered]@{sid=$sid}|ConvertTo-Json -Compress"
        sid = self.powershell_json(script)['sid']
        result = self.acl([target])[0]
        after = self.acl(upper)
        if before != after:
            raise RuntimeError('Parent or drive ACL changed')
        for identity, mask in [(sid, '0x001F01FF'), ('S-1-5-32-545', '0x001200A9'), ('S-1-15-2-1', '0x001200A9'), ('S-1-15-2-2', '0x001200A9')]:
            if sum(1 for rule in result['aces'] if rule['sid'] == identity and rule['mask'] == mask and rule['flags'] == 3 and rule['type'] == 'AccessAllowed' and not rule['inherited']) != 1:
                raise RuntimeError('Independent work-root ACL readback failed')
        receipt = {'root': result, 'upperBefore': before, 'upperAfter': after}
        (target / 'root-acl.json').write_text(json.dumps(receipt, indent=2), encoding='utf-8')
        return receipt

    def identity(self):
        script = "$me=[Security.Principal.WindowsIdentity]::GetCurrent().Name;$me|ConvertTo-Json -Compress"
        current = self.powershell_json(script)
        console = self.kernel.WTSGetActiveConsoleSessionId()
        if console == 0xFFFFFFFF:
            raise RuntimeError('No session is attached to the console')
        security = ctypes.WinDLL('wtsapi32', use_last_error=True)
        security.WTSQuerySessionInformationW.argtypes = [w.HANDLE, w.DWORD, ctypes.c_int, ctypes.POINTER(w.LPWSTR), ctypes.POINTER(w.DWORD)]
        security.WTSFreeMemory.argtypes = [ctypes.c_void_p]
        fields = []
        for kind in [7, 5]:
            value, count = w.LPWSTR(), w.DWORD()
            if not security.WTSQuerySessionInformationW(None, console, kind, ctypes.byref(value), ctypes.byref(count)):
                raise ctypes.WinError(ctypes.get_last_error())
            try:
                fields.append(value.value or '')
            finally:
                security.WTSFreeMemory(ctypes.cast(value, ctypes.c_void_p))
        desktop = '\\'.join(fields)
        if not fields[1] or desktop.casefold() != current.casefold():
            raise RuntimeError('SSH and console session %d are not the same user' % console)
        return {'sshName': current, 'consoleSession': console, 'desktopName': desktop, 'sameName': True}

    @contextmanager
    def task(self, name, user, session, executable, arguments, cwd, seconds):
        try:
            yield self.register_task(name, user, session, executable, arguments, cwd, seconds)
        finally:
            self.remove_task(name)

    def profile_snapshot(self):
        script = "$paths=@($env:USERPROFILE,$env:APPDATA,$env:LOCALAPPDATA);$dirs=@(foreach($p in $paths){[ordered]@{path=$p;names=@(Get-ChildItem -LiteralPath $p -Force|ForEach-Object{$_.Name}|Sort-Object)}});$r=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software',$false);try{$keys=@(foreach($one in $r.GetSubKeyNames()){$one;$sub=$r.OpenSubKey($one,$false);if($null -ne $sub){try{foreach($two in $sub.GetSubKeyNames()){$one+'\\'+$two}}finally{$sub.Dispose()}}})}finally{$r.Dispose()};$disks=@(foreach($d in @('C','D')){[ordered]@{drive=$d;freeBytes=(Get-PSDrive -Name $d).Free}});[ordered]@{directories=$dirs;registry=@($keys|Sort-Object);disks=$disks}|ConvertTo-Json -Depth 5 -Compress"
        return self.powershell_json(script)

    def register_task(self, name, user, session, executable, arguments, cwd, seconds):
        policy = task_policy(name, user)
        payload = {**policy, 'session': session, 'definition': task_definition(policy, executable, arguments, cwd, seconds, datetime.now(timezone.utc))}
        encoded = base64.b64encode(json.dumps(payload).encode('utf-8')).decode()
        script = "$p=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + encoded + "')));$s=[Activator]::CreateInstance([type]::GetTypeFromProgID('Schedule.Service'));$s.Connect();$f=$s.GetFolder('\\');foreach($t in $f.GetTasks(1)){if($t.Name -eq $p.name){throw 'Unique task already exists'}};$d=$s.NewTask(0);$d.XmlText=$p.definition;$r=$f.RegisterTaskDefinition($p.name,$d,2,$p.user,$p.password,$p.logonType,$null);$v=$r.Definition;$end=$v.Triggers.Item(1).EndBoundary;$delete=$v.Settings.DeleteExpiredTaskAfter;$limit=$v.Settings.ExecutionTimeLimit;if([string]::IsNullOrEmpty($end) -or [string]::IsNullOrEmpty($delete) -or [string]::IsNullOrEmpty($limit)){throw 'Task scheduler rejected expiry settings'};if([DateTimeOffset]::Parse($end) -ne [DateTimeOffset]::Parse($d.Triggers.Item(1).EndBoundary) -or [Xml.XmlConvert]::ToTimeSpan($delete) -ne [Xml.XmlConvert]::ToTimeSpan($d.Settings.DeleteExpiredTaskAfter) -or [Xml.XmlConvert]::ToTimeSpan($limit) -ne [Xml.XmlConvert]::ToTimeSpan($d.Settings.ExecutionTimeLimit)){throw 'Task expiry readback differs from definition'};$r.RunEx($null,4,[int]$p.session,$null)|Out-Null;[ordered]@{name=$r.Name;runLevel=$v.Principal.RunLevel;logonType=$v.Principal.LogonType;endBoundary=$end;deleteExpiredTaskAfter=$delete;executionTimeLimit=$limit;xml=$r.Xml}|ConvertTo-Json -Compress"
        return self.powershell_json(script)

    def remove_task(self, expected):
        task_policy(expected, 'current-user')
        list_script = "$s=[Activator]::CreateInstance([type]::GetTypeFromProgID('Schedule.Service'));$s.Connect();$names=@($s.GetFolder('\\').GetTasks(1)|ForEach-Object{$_.Name});ConvertTo-Json -InputObject $names -Compress"
        for name in task_deletions(self.powershell_json(list_script), expected):
            quoted = name.replace("'", "''")
            script = "$s=[Activator]::CreateInstance([type]::GetTypeFromProgID('Schedule.Service'));$s.Connect();$f=$s.GetFolder('\\');try{$t=$f.GetTask('" + quoted + "');if($t.Definition.RegistrationInfo.Description -ne '" + quoted + "'){throw 'Task ownership changed'};$f.DeleteTask('" + quoted + "',0)}catch{$e=$_.Exception;while($null -ne $e.InnerException){$e=$e.InnerException};if($e.HResult -notin @(-2147024894,-2147216625)){throw}};'true'"
            self.powershell_json(script)
        remaining = task_deletions(self.powershell_json(list_script), expected)
        if remaining:
            raise RuntimeError('Owned task remains after deletion')
        return {'remaining': 0}
