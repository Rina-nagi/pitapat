"""scrub-scan —— 交审前的脱敏自检。

扫的是放进仓库的东西：<base>...HEAD 里新增的行 + 动到的文件名，只算提交了的。
查几类：长得像真钥匙的形状（sk-…、私钥头这类认得准的）、主目录绝对路径
（macOS / Linux / Windows 三种写法）、内网段、用户自己的词表。
不查：「token = '一长串'」这种像钥匙的赋值和高熵串——认不准，假令牌会全中，
那一类审的时候人工看。

用法（在要交审的那棵树里跑）：
  mousecrew-tool scrub-scan [<base>] [--words <词表> …]
  mousecrew-tool scrub-scan --all [--words <词表> …]     还没有 base 的时候：扫暂存区和已跟踪文件
词表一行一条、不分大小写、# 开头是注释：行首 re: 的是正则，别的是字面量。
--words 能给多次，几份都扫；不给就读 ~/mousecrew/scrub-words.txt。
默认那份不在、或哪份是空的照常扫，说明写进结果那一行。
退出码：0 ＝ 0 命中 ｜ 1 ＝ 有命中 ｜ 2 ＝ 没扫成（⛔ 不等于 0 命中：base 错、不是 git 仓、
没有改动、显式给的词表不在 / 是目录 / 读不了、re: 那行写坏都是 2）。
"""
import argparse
import os
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from lib.contractlib import ToolError, git, resolve_base  # noqa: E402
from lib.safe_output import KEY_PATTERNS, mask_keys, run_masked  # noqa: E402

# 内置的几类（钥匙形状的表达式在 lib/safe_output.py，出口统一遮的那一个口也用它；主目录 / 内网是通用的）。
# 路径样式拼出来写，⛔ 字面量：这份文件自己也在被扫的那一版里。
_MACOS_USERS = '/' + 'Users' + '/'
_LINUX_USERS = '/' + 'home' + '/'
_WINDOWS_USERS = 'Users'
HOME_DIR = re.compile(
    re.escape(_MACOS_USERS) + r'[^/\\\s:]+'                       # macOS 主目录
    r'|' + re.escape(_LINUX_USERS) + r'[^/\\\s:]+'                # Linux 主目录
    r'|[A-Za-z]:[\\/]+' + _WINDOWS_USERS + r'[\\/]+[^/\\\s:]+'   # Windows 主目录（反斜杠 / 正斜杠两种）
)
INTERNAL_NET = re.compile(r'\b100\.(?:6[4-9]|[7-9]\d|1(?:[01]\d|2[0-7]))\.\d{1,3}\.\d{1,3}\b')
LINE_CAP = 120
DEFAULT_WORDS = '~/mousecrew/scrub-words.txt'

selftest_failed = []


def fail(message):
    raise ToolError('没扫成：%s（这不是 0 命中）' % message)


def user_words(path, explicit):
    try:
        with open(path, 'rb') as handle:
            raw = handle.read()
    except FileNotFoundError:
        if explicit:
            fail('词表 %s 不存在' % path)
        return [], '没有词表 %s，只查了内置的' % DEFAULT_WORDS
    except IsADirectoryError:
        fail('词表 %s 是个目录，读不了' % path)
    except OSError as error:
        fail('词表 %s 读不了：%s' % (path, error.strerror or error))
    try:
        text = raw.decode('utf-8')
    except UnicodeDecodeError:
        text = raw.decode('utf-8', 'replace')
    kinds = []
    for number, line in enumerate(text.splitlines(), 1):
        word = line.strip()
        if not word or word.startswith('#'):
            continue
        if not word.startswith('re:'):
            kinds.append(('词表 %r' % word, re.compile(re.escape(word), re.IGNORECASE)))
            continue
        if not word[3:]:
            fail('词表 %s 第 %d 行 re: 后面是空的' % (path, number))
        try:
            kinds.append(('词表 %r' % word, re.compile(word[3:], re.IGNORECASE)))
        except (re.error, OverflowError, RecursionError) as error:
            fail('词表 %s 第 %d 行的正则写坏了：%s' % (path, number, error))
    return kinds, None if kinds else '词表 %s 是空的，只查了内置的' % path


def builtin_matchers():
    """内置的几类：钥匙形状、主目录、内网段。自测只考这些，⛔ 带上用户词表。"""
    return ([('长得像钥匙的（%s）' % label, pattern) for label, pattern in KEY_PATTERNS]
            + [('主目录绝对路径', HOME_DIR), ('内网段', INTERNAL_NET)])


def match_kinds(kinds, text):
    return [(kind, pattern) for kind, pattern in kinds if pattern.search(text)]


def is_key_kind(kind):
    return kind.startswith('长得像钥匙的')


def key_in(text):
    return mask_keys(text) != (text or '')


def scan_lines(kinds, lines):
    """lines：[(来源, 文本)]，来源是「文件:行号」或「文件名 <路径>」。回 [(来源, 类别, 截过的文本)]。
    文本里有钥匙时整行隐去（一行可以中好几类，另一类命中也可能把钥匙带出来）；
    来源 / 类别标签 / 报错里的钥匙形状不在这一层遮，归 lib/safe_output 的出口统一口。"""
    hits = []
    seen = set()
    for origin, text in lines:
        found = match_kinds(kinds, text)
        if not found:
            continue
        shown = '' if key_in(text) else text[:LINE_CAP]
        for kind, _ in found:
            record = (origin, kind, shown)
            if record not in seen:
                seen.add(record)
                hits.append(record)
    return hits


def selftest(kinds):
    """零和读不到从外面看是同一个数：先拿一定该中、一定不该中的几句考内置类别，再信它报的 0。
    该中的样本是拼出来的，⛔ 字面量：脱敏扫的是新增行，源码里不能有命中形状。"""
    macos_home = '/' + 'Users' + '/somebody/file.md'
    linux_home = '/' + 'home' + '/somebody/file.md'
    windows_home = 'C:' + '\\' + 'Users' + '\\' + 'somebody' + '\\' + 'file.md'
    net_sample = '.'.join(['100', '66', '206', '78'])
    key_sample = 'sk-' + 'abcdefghijklmnopqrstuvwx'
    must = [
        'see %s' % macos_home, 'see %s' % linux_home,
        'see %s' % windows_home, 'host %s up' % net_sample,
        'key: "%s"' % key_sample, '-----BEGIN ' + 'OPENSSH' + ' PRIVATE KEY-----',
    ]
    for sentence in must:
        if not match_kinds(kinds, sentence):
            selftest_failed.append('这台机器的表达式认不出「%s」' % sentence)
    mustnot = [
        'a lizard', 'host ' + '.'.join(['100', '63', '1', '1']) + ' up',
        'host ' + '.'.join(['100', '128', '1', '1']) + ' up',
        'crew-task-board-reply-attachment-tool', 'token: "fake-token-for-tests"',
        'see /etc/hosts and /tmp/x.md',
    ]
    for sentence in mustnot:
        if match_kinds(kinds, sentence):
            selftest_failed.append('这台机器的表达式把「%s」也算成命中' % sentence)


def display_name(name):
    """显示用：照 git 的 C 转义包引号（扫用原名，显示照原样给人看；出口会遮）。"""
    if not re.search(r'[\x00-\x1f\x7f"\\]', name):
        return name
    esc = []
    for ch in name:
        code = ord(ch)
        if ch == '\\':
            esc.append('\\\\')
        elif ch == '"':
            esc.append('\\"')
        elif ch == '\n':
            esc.append('\\n')
        elif ch == '\t':
            esc.append('\\t')
        elif code < 0x20 or code == 0x7f:
            esc.append('\\%03o' % code)
        else:
            esc.append(ch)
    return '"%s"' % ''.join(esc)


def added_lines(repo, base):
    """<base>...HEAD 里新增的行：[(文件:行号, 文本)]，动到的文件名，和要扫的文件名（删掉的不扫：删是把它拿出仓库）。
    文件名用 -z 拿原名扫：git 的 C 转义会把控制字符变成字母（\t→t），词边界就不成立。"""
    def names(*extra):
        return [row for row in git(repo, 'diff', '--name-only', '-z', *extra, '%s...HEAD' % base).split('\x00') if row]
    files = names()
    kept = names('--diff-filter=d')
    out = git(repo, 'diff', '-U0', '--no-color', '%s...HEAD' % base)
    # +++/--- 只在第一个 @@ 之前算文件头；正文里以 ++ 开头的新增行（+++ xxx）不能被吃掉
    lines, current, number, in_hunks = [], None, None, False
    for row in out.splitlines():
        if row.startswith('diff --git'):
            current, number, in_hunks = None, None, False
        elif not in_hunks and row.startswith('+++'):
            current = row[6:] if row.startswith('+++ b/') else row[4:]
        elif row.startswith('@@'):
            match = re.search(r'\+(\d+)', row)
            number = int(match.group(1)) - 1 if match else 0
            in_hunks = True
        elif in_hunks and row.startswith('+') and current is not None and number is not None:
            number += 1
            lines.append(('%s:%d' % (current, number), row[1:]))
    return files, kept, lines


def staged_and_tracked(repo):
    """--all：暂存区 + 已跟踪文件的内容和文件名（还没有 base 的时候用）。
    暂存区读 index（git show :file），已跟踪文件读工作树，两版都扫（哪一版有钥匙都不能报干净）；
    工作树里删了的只扫 index 那版，读了但读不了（chmod 000）退 2，不报干净。
    文件名用 -z 拿原名：控制字符不做 C 转义，词边界才成立。"""
    names = sorted(set(git(repo, 'ls-files', '-z').split('\x00')) - {''})
    if not names:
        fail('暂存区和已跟踪文件都是空的（没扫成：先 git add 点什么）')
    lines, unreadable = [], []
    for name in names:
        try:
            blob = git(repo, 'show', ':%s' % name)
        except ToolError:
            unreadable.append(name)
            continue
        for number, text in enumerate(blob.splitlines(), 1):
            lines.append(('%s:%d' % (name, number), text))
        path = os.path.join(repo, name)
        try:
            with open(path, 'rb') as handle:
                raw = handle.read()
        except FileNotFoundError:
            continue    # 工作树里删了：只扫 index 里那版
        except OSError:
            unreadable.append(name)
            continue
        for number, text in enumerate(raw.decode('utf-8', 'replace').splitlines(), 1):
            lines.append(('%s:%d' % (name, number), text))
    if unreadable:
        fail('暂存区里有读不了的文件：%s（要么真的 add / 恢复可读，扫不了不能当干净）'
             % '、'.join(unreadable[:3]))
    return names, lines


def report(hits, where):
    for origin, kind, shown in hits:
        print('%s ［%s］%s' % (origin, kind, (' ' + shown) if shown else ''))
    print('⛔ %d 处命中（%s）' % (len(hits), where))


def run(args):
    try:
        repo = git(os.getcwd(), 'rev-parse', '--show-toplevel').strip()
    except ToolError:
        fail('这里不是一个 git 仓')
    kinds, notes = builtin_matchers(), []
    for path in args.words or [os.path.expanduser(DEFAULT_WORDS)]:
        found, note = user_words(path, args.words is not None)
        kinds += found
        notes += [note] if note else []
    selftest(builtin_matchers())
    if selftest_failed:
        fail(selftest_failed[0])
    if args.all_mode:
        files, lines = staged_and_tracked(repo)
        kept = files
        where = '暂存区+已跟踪，%d 个文件、%d 行' % (len(files), len(lines))
    else:
        base = args.base or resolve_base(repo, None)
        if base is None:
            fail('HEAD 是第一个提交，没有 base：用 --all 扫暂存区和已跟踪文件')
        try:
            files, kept, lines = added_lines(repo, base)
        except ToolError as error:
            fail(str(error))
        if not files:
            fail('%s...HEAD 没有任何改动（还没提交？base 给错了？）' % base)
        where = '%s...%s，%d 个文件、%d 行新增' % (
            git(repo, 'rev-parse', '--short', base).strip(),
            git(repo, 'rev-parse', '--short', 'HEAD').strip(), len(files), len(lines))
    where += ''.join('；' + note for note in notes)
    hits = scan_lines(kinds, [('文件名 %s' % display_name(name), name) for name in kept] + lines)
    if hits:
        report(hits, where)
        return 1
    print('✅ 0 命中（%s）' % where)
    return 0


def main():
    parser = argparse.ArgumentParser(
        prog='mousecrew-tool scrub-scan',
        description='交审前的脱敏自检：扫新增行和动到的文件名。',
    )
    parser.add_argument('base', nargs='?', help='起点（默认：origin/HEAD > origin/main > origin/master > 本地 main > 本地 master）')
    parser.add_argument('--words', action='append',
                        help='词表，能给多次（不给就读 %s）。一行一条，# 注释，不分大小写；行首 re: 是正则。'
                             '显式给的不在、哪份读不了、re: 那行写坏都退 2（没扫成，不是 0 命中）' % DEFAULT_WORDS)
    parser.add_argument('--all', dest='all_mode', action='store_true',
                        help='还没有 base 的时候：扫暂存区和已跟踪文件')
    args = parser.parse_args()
    try:
        return run(args)
    except ToolError as error:
        print('⛔ %s' % error, file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(run_masked(main))
