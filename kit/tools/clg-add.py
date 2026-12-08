#!/usr/bin/env python3
"""clg-add —— 往 changelog 顶部追加一条，追加完核行数，失败原文件一个字不动。

用法：
  mousecrew-tool clg-add <条目文件> [--file <changelog>]

  --file 不给就是当前目录的 changelog.md；还没有这份 changelog 就建。
  条目第一行写「━━ @now · 标题」，@now 换成当下的日期钟点（不手写，手写容易错）。
  第一行不是「━━ 」开头、手写的钟点晚于现在、这条已经在里面（第一行完全相同）、
  条目是空的：都不写入，说清为什么，退 1。
  写入先落同目录的临时文件、核完行数再原子换上；中途任何失败，原 changelog 不变。
"""
import argparse
import datetime
import os
import re
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from lib.contractlib import ToolError  # noqa: E402
from lib.safe_output import run_masked  # noqa: E402

FIRST_LINE = re.compile(r'^━━ (20\d{2}-\d{2}-\d{2})（(\d{2}):(\d)([\dx])')


def read_bytes(path, what):
    try:
        with open(path, 'rb') as handle:
            return handle.read()
    except FileNotFoundError:
        raise ToolError('%s不存在：%s' % (what, path)) from None
    except OSError as error:
        raise ToolError('%s读不了：%s（%s）' % (what, path, error.strerror or error)) from None


def stamp(entry):
    """第一行里的 @now 换成当下的「2026-01-02（15:04 +08）」；只认第一行，连它后面那个空格一起换掉。"""
    lines = entry.split('\n')
    if '@now' not in lines[0]:
        return entry
    now = datetime.datetime.now().astimezone().strftime('%Y-%m-%d（%H:%M %Z）')
    lines[0] = re.sub(r'@now ?', now, lines[0], count=1)
    return '\n'.join(lines)


def refuse(message):
    print('⛔ %s' % message, file=sys.stderr)
    return 1


def check_clock(first):
    """手写的钟点不许晚于现在（只拦今天：写明天的日期那种糊弄拦不住，所以有 @now 能不手写就不手写）。"""
    found = FIRST_LINE.match(first)
    if not found:
        return None
    day, hour, ten, one = found.groups()
    now = datetime.datetime.now()
    if day != now.strftime('%Y-%m-%d'):
        return None
    written = int(hour) * 60 + int(ten) * 10 + (0 if one == 'x' else int(one))
    current = now.hour * 60 + now.minute
    if written > current:
        return refuse('标题写的 %s:%s 比现在（%s）还晚——钟点别凭印象，第一行写 @now 让它填'
                      % (hour, ten + one, now.strftime('%H:%M')))
    return None


def main(argv):
    parser = argparse.ArgumentParser(
        prog='mousecrew-tool clg-add',
        description='往 changelog 顶部追加一条（第一行「━━ @now · 标题」），写完核行数，失败原文件不变。',
    )
    parser.add_argument('entry', help='条目文件')
    parser.add_argument('--file', default=None, help='changelog 路径（默认当前目录的 changelog.md；没有就建）')
    args = parser.parse_args(argv)

    raw = read_bytes(args.entry, '条目文件')
    if not raw:
        return refuse('条目文件是空的：%s' % args.entry)
    entry = raw.decode('utf-8', errors='replace')
    entry = stamp(entry)
    first = entry.split('\n', 1)[0]
    if not first.startswith('━━ '):
        return refuse('条目第一行得以「━━ 」开头（格式：━━ @now · 标题）')
    refused = check_clock(first)
    if refused is not None:
        return refused

    path = args.file or os.path.join(os.getcwd(), 'changelog.md')
    if os.path.exists(path):
        old = read_bytes(path, 'changelog').decode('utf-8', errors='replace')
        if first in old.splitlines():
            return refuse('这条已经在 changelog 里了（第一行完全相同），没写入')
        creating = False
    else:
        old = ''
        creating = True

    new = entry + '\n' + old
    expected = entry.count('\n') + 1 + old.count('\n')

    directory = os.path.dirname(os.path.abspath(path))
    if not os.path.isdir(directory):
        raise ToolError('changelog 的目录不存在：%s（只建 changelog 文件，不建目录）' % directory)
    handle, temp = tempfile.mkstemp(prefix='.changelog-', dir=directory)
    try:
        with os.fdopen(handle, 'w', encoding='utf-8', newline='') as out:
            out.write(new)
        # 读回核行数：通用换行模式会把 \r\n、\r 都看成换行。条目里夹着孤 \r 时，
        # 读回的行数和按 \n 算的对不上 ⇒ 这份写下的东西行数核不准，不写。
        with open(temp, encoding='utf-8') as check:
            written = check.read()
        if written.count('\n') != expected:
            os.unlink(temp)
            return refuse('行数不对：写完读回是 %d 行，按条目算该 %d 行（条目里可能混着孤 \\r），没写入'
                          % (written.count('\n'), expected))
        if not creating:
            try:
                os.chmod(temp, os.stat(path).st_mode & 0o777)
            except OSError:
                pass
        os.replace(temp, path)
    except BaseException:
        try:
            os.unlink(temp)
        except OSError:
            pass
        raise

    added = entry.count('\n') + 1
    if creating:
        print('✅ 新建 %s，+ %d 行' % (path, added))
    else:
        print('✅ %s +%d 行（%d → %d）' % (path, added, old.count('\n'), new.count('\n')))
    return 0


if __name__ == '__main__':
    sys.exit(run_masked(lambda: main(sys.argv[1:])))
