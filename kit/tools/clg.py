#!/usr/bin/env python3
"""clg —— 在项目的 changelog 里按词查一件事，按日期块整条端出来。

用法：
  mousecrew-tool clg <词> [词 …]     # 多个词是「或」，任一命中就收出那块；字面匹配，不分大小写
  mousecrew-tool clg 词 --file <changelog>     # 不给就是当前目录的 changelog.md，没有就说清
  mousecrew-tool clg 词 -c 6                   # 每条命中多给几行上下文（默认 3）
  mousecrew-tool clg 词 -n 5                   # 只看最近 5 块（默认 12）
  mousecrew-tool clg 词 --all                  # 不限块数

changelog 按日期标题切块：「## 2026-…」和「━━ 2026-…」两种写法都认，越靠前的块越新。
一个日期标题都没有的 changelog 也搜得出（整份算一块）。
它只读那一份文件，不猜 changelog 在哪；要知道「为什么变成这样」先搜它，再改快照。
"""
import argparse
import os
import re
import signal
import sys

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from lib.contractlib import ToolError  # noqa: E402
from lib.safe_output import run_masked  # noqa: E402

if hasattr(signal, 'SIGPIPE'):
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)

DATE_HEAD = re.compile(r'^(?:##|━━)\s+(20\d{2}-\d{2}-\d{2}.*)$')
NO_DATE_TITLE = '（整份没有日期标题，算一块）'


def load_blocks(text):
    """把 changelog 切成 (标题, 起始行号, 正文行列表)。文件头部没有标题的部分归入一个占位块。"""
    lines = text.splitlines()
    blocks, title, start, body = [], NO_DATE_TITLE, 1, []
    for idx, line in enumerate(lines, 1):
        head = DATE_HEAD.match(line)
        if head:
            if body:
                blocks.append((title, start, body))
            title, start, body = head.group(1), idx, []
        else:
            body.append((idx, line))
    if body:
        blocks.append((title, start, body))
    return blocks


def main(argv):
    parser = argparse.ArgumentParser(
        prog='mousecrew-tool clg',
        description='在 changelog 里按词查（多个词是「或」），按日期块整条端出来，最新在前。',
    )
    parser.add_argument('words', nargs='+', help='要查的词，字面匹配、不分大小写')
    parser.add_argument('--file', default=None, help='changelog 路径（默认当前目录的 changelog.md）')
    parser.add_argument('-c', '--context', type=int, default=3, help='每处命中前后各给几行（默认 3）')
    parser.add_argument('-n', '--num', type=int, default=12, help='最多给最近几块（默认 12）')
    parser.add_argument('--all', action='store_true', help='不限块数')
    args = parser.parse_args(argv)

    path = args.file or os.path.join(os.getcwd(), 'changelog.md')
    if not os.path.isfile(path):
        print('⛔ 找不到 changelog：%s（不给 --file 时认当前目录的 changelog.md）' % path, file=sys.stderr)
        return 1
    try:
        with open(path, encoding='utf-8', errors='replace') as handle:
            text = handle.read()
    except OSError as error:
        raise ToolError('changelog %s 读不了：%s' % (path, error.strerror or error)) from None

    pats = [re.compile(re.escape(word), re.I) for word in args.words]
    hits = []
    for title, start, body in load_blocks(text):
        matched = [(no, ln) for no, ln in body if any(p.search(ln) for p in pats)]
        # 标题行不在 body 里，得单独搜——只写在标题里的词（单号、项目名）整条搜不到。
        if not matched and not any(p.search(title) for p in pats):
            continue
        hits.append((title, start, body, matched))

    if not hits:
        # 「没搜到」不等于「不存在」：换个说法再搜一次，或者它真的从没被记过。
        print('changelog 里没搜到 %s（%s）。' % (' / '.join(args.words), path))
        print('这只说明这些词没出现过——换个说法再搜一次，或者它真的没被记过。')
        return 0

    shown = hits if args.all else hits[:args.num]
    print('「%s」命中 %d 个时间块%s（最上面的最新，它盖过下面的）\n'
          % (' / '.join(args.words), len(hits), '' if args.all else '，下面是最近 %d 个' % len(shown)))

    for title, start, body, matched in shown:
        print('━━ %s  （%s:%d）' % (title, path, start))
        index_of = {no: i for i, (no, _) in enumerate(body)}
        printed = set()
        if not matched:  # 只有标题命中：给开头几行，看得出这条讲什么
            for text_line in [t for _, t in body if t.strip()][:args.context]:
                print('    %s' % text_line)
            print()
        for no, _line in matched:
            i = index_of[no]
            for j in range(max(0, i - args.context), min(len(body), i + args.context + 1)):
                lno, text_line = body[j]
                if lno in printed:
                    continue
                printed.add(lno)
                mark = '›' if lno == no else ' '
                print('  %s %s' % (mark, text_line))
            print()
    if not args.all and len(hits) > len(shown):
        print('… 还有 %d 个更早的时间块，加 --all 看全部' % (len(hits) - len(shown)))
    return 0


if __name__ == '__main__':
    sys.exit(run_masked(lambda: main(sys.argv[1:])))
