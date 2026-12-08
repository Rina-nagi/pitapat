#!/usr/bin/env python3
"""timeout —— 给一条命令限时，到点收掉命令和它底下的整棵进程树。

用法：
  mousecrew-tool timeout <秒> <命令> [参数…]

退出码：命令自己退出就沿用它的退出码；到点退 124；命令起不来退 127；参数不对退 2。
命令不进入新的进程组。POSIX 到点时按 ps 现找父子树，先 TERM，2 秒后仍在的 KILL；
包装器收到 TERM / INT / HUP 时转给命令树。Windows 按进程表核对身份后强收整棵树；
收到控制台中断时也收树再退出。
"""
import os
import signal
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from lib.contractlib import ToolError  # noqa: E402
from lib.proctree import stop_tree, windows_child_birth  # noqa: E402
from lib.safe_output import run_masked  # noqa: E402
from lib.windows_command import prepare_windows_command  # noqa: E402


def parse_seconds(text):
    try:
        seconds = float(text)
    except (TypeError, ValueError):
        raise ToolError('timeout：秒数要是正数') from None
    if seconds <= 0 or seconds == float('inf') or seconds != seconds:
        raise ToolError('timeout：秒数要是正数')
    return seconds


def main():
    if len(sys.argv) == 2 and sys.argv[1] in ('-h', '--help'):
        print(__doc__)
        return 0
    if len(sys.argv) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    seconds = parse_seconds(sys.argv[1])
    command = sys.argv[2:]
    if os.name == 'nt':
        command = prepare_windows_command(command, os.environ)
    try:
        child = subprocess.Popen(command)
        birth_ticks = windows_child_birth(child) if os.name == 'nt' else None
    except FileNotFoundError:
        print('timeout：起不来 %s：命令不存在' % command[0], file=sys.stderr)
        return 127
    except OSError as error:
        print('timeout：起不来 %s：%s' % (command[0], error), file=sys.stderr)
        return 127

    forwarded = {'signal': None}

    def forward(number, _frame):
        if forwarded['signal'] is None:
            forwarded['signal'] = number
            if child.poll() is None:
                stop_tree(child.pid, number, child=child, birth_ticks=birth_ticks)

    watched = [signal.SIGINT, signal.SIGTERM]
    if hasattr(signal, 'SIGHUP'):
        watched.append(signal.SIGHUP)
    if hasattr(signal, 'SIGBREAK'):
        watched.append(signal.SIGBREAK)
    previous = {number: signal.signal(number, forward) for number in watched}
    deadline = time.monotonic() + seconds
    timed_out = False
    try:
        while child.poll() is None:
            if forwarded['signal'] is not None:
                break
            if time.monotonic() >= deadline:
                timed_out = True
                count = stop_tree(child.pid, child=child, birth_ticks=birth_ticks)
                print('timeout：到了 %g 秒，收掉 %d 个进程' % (seconds, count), file=sys.stderr)
                break
            time.sleep(0.05)
        returncode = child.wait()
    finally:
        for number, handler in previous.items():
            signal.signal(number, handler)

    if forwarded['signal'] is not None:
        return 128 + forwarded['signal']
    if timed_out:
        return 124
    return returncode if returncode >= 0 else 128 - returncode


if __name__ == '__main__':
    sys.exit(run_masked(main))
