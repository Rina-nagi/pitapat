import base64
import json
import os
import signal
import subprocess
import sys
import time


def windows_processes():
    script = r'''$PSModuleAutoLoadingPreference='None'
Import-Module Microsoft.PowerShell.Utility -ErrorAction Stop
Import-Module CimCmdlets -ErrorAction Stop
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$rows=@(Get-CimInstance Win32_Process | ForEach-Object {
  if ($null -ne $_.CreationDate) {
    [pscustomobject]@{pid=[int]$_.ProcessId;parent=[int]$_.ParentProcessId;
      birth=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds();
      ticks=$_.CreationDate.ToUniversalTime().ToFileTimeUtc().ToString();command=$_.CommandLine}
  }
})
[Console]::WriteLine((ConvertTo-Json -InputObject $rows -Compress -Depth 3))'''
    encoded = base64.b64encode(script.encode('utf-16le')).decode('ascii')
    executable = os.path.join(os.environ['SystemRoot'], 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    run = subprocess.run([executable, '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
                         capture_output=True, encoding='utf-8', errors='replace', timeout=30,
                         creationflags=subprocess.CREATE_NO_WINDOW)
    if run.returncode != 0:
        raise OSError('读取 Windows 进程表失败')
    rows = json.loads(run.stdout)
    if not isinstance(rows, list) or any(not isinstance(row, dict) or
            not isinstance(row.get('pid'), int) or not isinstance(row.get('parent'), int) or
            not isinstance(row.get('birth'), int) or not str(row.get('ticks', '')).isdigit()
            for row in rows):
        raise ValueError('Windows 进程表格式无效')
    return rows


def windows_api():
    import ctypes
    from ctypes import wintypes

    api = ctypes.WinDLL('kernel32', use_last_error=True)
    api.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    api.OpenProcess.restype = wintypes.HANDLE
    api.GetProcessTimes.argtypes = [wintypes.HANDLE, *([ctypes.POINTER(wintypes.FILETIME)] * 4)]
    api.GetProcessTimes.restype = wintypes.BOOL
    api.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
    api.TerminateProcess.restype = wintypes.BOOL
    api.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    api.WaitForSingleObject.restype = wintypes.DWORD
    api.CloseHandle.argtypes = [wintypes.HANDLE]
    api.CloseHandle.restype = wintypes.BOOL
    return api


def windows_handle_birth(api, handle):
    import ctypes
    from ctypes import wintypes

    creation, exit_time, kernel, user = (wintypes.FILETIME() for _ in range(4))
    if not api.GetProcessTimes(handle, ctypes.byref(creation), ctypes.byref(exit_time),
                               ctypes.byref(kernel), ctypes.byref(user)):
        return None
    ticks = (creation.dwHighDateTime << 32) | creation.dwLowDateTime
    # CIM CreationDate truncates FILETIME's 100-ns units to microseconds.
    return str((ticks // 10) * 10)


def windows_child_birth(child):
    try:
        return windows_handle_birth(windows_api(), int(child._handle))
    except (OSError, AttributeError, TypeError, ValueError):
        return None


def windows_extend_tree(owned, rows):
    changed = True
    while changed:
        changed = False
        for row in rows:
            parent = owned.get(row['parent'])
            if parent and int(row['ticks']) > int(parent['ticks']) and row['pid'] not in owned:
                owned[row['pid']] = row
                changed = True
    return owned


def windows_tree(root_pid, birth_ticks, rows):
    root = next((row for row in rows if row['pid'] == root_pid and row['ticks'] == birth_ticks), None)
    if root is None:
        return []
    return list(windows_extend_tree({root_pid: root}, rows).values())

def process_tree(root_pid):
    root = int(root_pid)
    try:
        run = subprocess.run(
            ['ps', '-axo', 'pid=,ppid='],
            capture_output=True,
            text=True,
            errors='replace',
        )
    except OSError:
        return [root]
    if run.returncode != 0:
        return [root]
    children = {}
    for line in run.stdout.splitlines():
        parts = line.split()
        if len(parts) != 2 or not all(part.isdigit() for part in parts):
            continue
        pid, parent = map(int, parts)
        children.setdefault(parent, []).append(pid)
    found = [root]
    for pid in found:
        found.extend(children.get(pid, ()))
    return found


def signal_group(pid, number):
    try:
        os.killpg(pid, number)
    except (ProcessLookupError, PermissionError):
        pass


def posix_group_exists(pid):
    try:
        os.killpg(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def posix_group_has_live(pid):
    try:
        run = subprocess.run(['ps', '-axo', 'pgid=,stat='], capture_output=True, text=True, timeout=1, check=True)
        rows = [line.split() for line in run.stdout.splitlines() if line.strip()]
        if not rows or any(len(row) != 2 or not row[0].isdigit() for row in rows):
            return None
        return any(int(group) == pid and not state.startswith('Z') for group, state in rows)
    except (OSError, subprocess.SubprocessError):
        return None


def is_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def windows_stop_tree(root_pid, child, birth_ticks):
    handles = {}
    known = {}
    try:
        if birth_ticks is None:
            raise ValueError('进程出生时间不可读')
        rows = windows_processes()
        tracked = windows_tree(root_pid, birth_ticks, rows)
        if not tracked:
            if child is not None and child.poll() is None:
                print('进程表没有确认根进程，没法确认收干净了', file=sys.stderr)
                child.kill()
            return 0
        if child is None or child.poll() is not None:
            print('根进程已退出，没法确认收干净了', file=sys.stderr)
            return 0
        api = windows_api()
        known[root_pid] = tracked[0]
        # Keep verified handles open across scans so parent PIDs cannot be reused mid-traversal.
        for _ in range(3):
            candidates = windows_extend_tree(dict(known), rows)
            for pid, row in candidates.items():
                if pid in known or row['parent'] not in known:
                    continue
                handle = api.OpenProcess(0x100001 | 0x1000, False, pid)
                if not handle:
                    continue
                if windows_handle_birth(api, handle) != row['ticks']:
                    api.CloseHandle(handle)
                    continue
                handles[pid] = handle
                known[pid] = row
            for pid in reversed(list(handles)):
                handle = handles[pid]
                if api.WaitForSingleObject(handle, 0) == 258:
                    if not api.TerminateProcess(handle, 1) or api.WaitForSingleObject(handle, 5000) != 0:
                        print('进程 %d 没能收掉，没法确认收干净了' % pid, file=sys.stderr)
            if child.poll() is None:
                child.kill()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    print('根进程没能收掉，没法确认收干净了', file=sys.stderr)
            rows = windows_processes()
            candidates = windows_extend_tree(dict(known), rows)
            present = {(row['pid'], row['ticks']) for row in rows}
            remaining = [row for row in candidates.values() if (row['pid'], row['ticks']) in present]
            if not remaining:
                return len(known)
        print('进程树多轮后仍未收干净', file=sys.stderr)
        return len(known) - sum((row['pid'], row['ticks']) in present for row in known.values())
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        print('读不到进程表，没法确认收干净了', file=sys.stderr)
        if child is not None and child.poll() is None:
            child.kill()
        return 0
    finally:
        if handles:
            for handle in handles.values():
                api.CloseHandle(handle)


def has_exited(pid, child):
    # A direct child that died stays a zombie until reaped, and kill(pid, 0) still succeeds on it.
    if child is not None and pid == child.pid:
        return child.poll() is not None
    return not is_alive(pid)


def stop_tree(root_pid, first_signal=signal.SIGTERM, grace=2.0, child=None, birth_ticks=None):
    if os.name == 'nt':
        return windows_stop_tree(root_pid, child, birth_ticks)
    pids = process_tree(root_pid)
    for pid in reversed(pids):
        try:
            os.kill(pid, first_signal)
        except ProcessLookupError:
            pass
    deadline = time.monotonic() + grace
    while time.monotonic() < deadline:
        if all(has_exited(pid, child) for pid in pids):
            return len(pids)
        time.sleep(0.05)
    for pid in reversed(pids):
        if has_exited(pid, child):
            continue
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    return len(pids)
