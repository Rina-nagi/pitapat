#!/usr/bin/env python3
"""orphan-tests —— 只读列出没人管、跑得过久的 node --test 进程。

用法：
  mousecrew-tool orphan-tests [--min 分钟] [--brief]

认法：命令行里有 node 和 --test，或者命令行里带 test-run 的现场目录（系统临时目录下的 mousecrew-test-run-*，
名额锁和排队那两个固定目录不算），超过 --min 分钟；POSIX 上父进程是 1，或父进程是一层
父进程为 1 的 shell；Windows 上父进程不存在，或该进程号已被更晚出生的进程占用。
只输出进程号、时长、CPU、工作目录和测试文件（现场留下的写「现场留下的：<现场目录名>」）；Windows 暂取不到 CPU 和工作目录时写问号，不输出环境变量，
也不杀进程。默认 15 分钟。
"""
import argparse
import os
import re
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from lib.contractlib import ToolError  # noqa: E402
from lib.proctree import windows_processes  # noqa: E402
from lib.safe_output import run_masked  # noqa: E402

SHELLS = {'bash', 'sh', 'zsh'}
SCENE_PREFIX = 'mousecrew-test-run-'
SCENE_OTHER_DIRS = ('mousecrew-test-run-locks', 'mousecrew-test-run-slots')
SCENE = re.compile(r'''(?<![^\s/\\'"])''' + re.escape(SCENE_PREFIX) + r'[\w-]+')


def scene_of(command):
    return next((name for name in SCENE.findall(command) if name not in SCENE_OTHER_DIRS), None)


def etime_seconds(text):
    days = 0
    if '-' in text:
        day_text, text = text.split('-', 1)
        days = int(day_text)
    parts = [int(part) for part in text.split(':')]
    while len(parts) < 3:
        parts.insert(0, 0)
    hours, minutes, seconds = parts
    return days * 86400 + hours * 3600 + minutes * 60 + seconds


def cwd_of(pid):
    try:
        run = subprocess.run(
            ['lsof', '-a', '-p', str(pid), '-d', 'cwd', '-Fn'],
            capture_output=True,
            text=True,
            errors='replace',
        )
    except OSError:
        return '?'
    if run.returncode != 0:
        return '?'
    for line in run.stdout.splitlines():
        if line.startswith('n'):
            return line[1:]
    return '?'


def parse_ps(text):
    rows = []
    for line in text.splitlines():
        columns = line.split(None, 4)
        if len(columns) != 5:
            continue
        pid, parent, elapsed, cpu, command = columns
        try:
            rows.append({
                'pid': int(pid),
                'parent': int(parent),
                'elapsed': etime_seconds(elapsed),
                'cpu': float(cpu),
                'command': command,
            })
        except ValueError:
            continue
    return rows


def find_orphans(rows, min_minutes, cwd_reader=cwd_of):
    by_pid = {row['pid']: row for row in rows}

    def orphaned(parent_pid):
        if parent_pid == 1:
            return True
        parent = by_pid.get(parent_pid)
        if not parent or parent['parent'] != 1:
            return False
        first = parent['command'].split()[0].rsplit('/', 1)[-1].lstrip('-')
        return first in SHELLS

    found = []
    for row in rows:
        words = row['command'].split()
        if not words:
            continue
        is_test = 'node' in words[0] and '--test' in row['command']
        scene = scene_of(row['command'])
        if not (is_test or scene) or not orphaned(row['parent']):
            continue
        if row['elapsed'] < min_minutes * 60:
            continue
        test_file = next((word for word in reversed(words) if word.endswith(('.js', '.mjs', '.cjs'))), '') \
            if is_test else '现场留下的：' + scene
        found.append((row['pid'], row['elapsed'], row['cpu'], cwd_reader(row['pid']), test_file))
    return found


def windows_orphans(rows, min_minutes, now_ms):
    by_pid = {row['pid']: row for row in rows}
    found = []
    for row in rows:
        command = row.get('command') or ''
        is_test = bool(re.match(r'^\s*(?:"[^"]*[\\/]node(?:\.exe)?"|\S*[\\/]node(?:\.exe)?|node(?:\.exe)?)(?:\s|$)', command, re.I)
                       and re.search(r'(?:^|\s)--test(?:\s|$)', command))
        scene = scene_of(command)
        if not (is_test or scene):
            continue
        parent = by_pid.get(row['parent'])
        if parent is not None and int(parent['ticks']) <= int(row['ticks']):
            continue
        elapsed = max(0, (now_ms - row['birth']) // 1000)
        if elapsed < min_minutes * 60:
            continue
        words = re.findall(r'"([^"]*)"|(\S+)', command)
        files = [a or b for a, b in words]
        test_file = next((word for word in reversed(files) if word.endswith(('.js', '.mjs', '.cjs'))), '') \
            if is_test else '现场留下的：' + scene
        found.append((row['pid'], elapsed, None, '?', test_file))
    return found


def main():
    parser = argparse.ArgumentParser(prog='mousecrew-tool orphan-tests')
    parser.add_argument('--min', type=float, default=15, help='跑了超过几分钟才算（单位分钟，默认 15）')
    parser.add_argument('--brief', action='store_true', help='只打一行：几个、几个在吃 CPU、在哪些目录')
    args = parser.parse_args()
    if args.min < 0:
        raise ToolError('orphan-tests：--min 不能小于 0')
    if os.name == 'nt':
        try:
            found = windows_orphans(windows_processes(), args.min, int(time.time() * 1000))
        except (OSError, ValueError, KeyError, subprocess.SubprocessError):
            raise ToolError('orphan-tests：读取 Windows 进程表失败') from None
    else:
        run = subprocess.run(
            ['ps', '-axo', 'pid=,ppid=,etime=,%cpu=,command='],
            capture_output=True,
            text=True,
            errors='replace',
        )
        if run.returncode != 0:
            raise ToolError('ps 读取失败：%s' % (run.stderr or run.stdout).strip())
        found = find_orphans(parse_ps(run.stdout), args.min)
    if args.brief:
        if not found:
            print('孤儿测试进程：0 个（只认没人管、跑了 %g 分钟以上的 node --test 和 test-run 现场留下的）' % args.min)
            return 0
        hot = '?' if any(row[2] is None for row in found) else str(sum(1 for row in found if row[2] >= 50))
        places = sorted({row[3] for row in found})
        print('🔴 孤儿测试进程 %d 个（%s 个在吃 CPU）：在 %s' % (len(found), hot, '、'.join(places)))
        return 0
    if not found:
        print('没有。这个工具只认 node --test 和 test-run 现场留下的进程。')
        return 0
    for pid, age, cpu, cwd, test_file in sorted(found, key=lambda row: -row[1]):
        cpu_text = '?' if cpu is None else '%g%%' % cpu
        print('%d\t%d时%02d分\tCPU %s\t%s\t%s' % (pid, age // 3600, age % 3600 // 60, cpu_text, cwd, test_file))
    return 0


if __name__ == '__main__':
    sys.exit(run_masked(main))
