#!/usr/bin/env python3
"""test-run —— 用最小环境、假家、限时和低优先级跑测试或构建。

用法：
  mousecrew-tool test-run [--secs <秒>] [--env 名=值 ...] [--lane normal] [--real-home] -- <命令...>

只传给命令 PATH、HOME、TMPDIR、LANG、CLAUDE_CONFIG_DIR 和显式的 --env；Windows 另传启动程序所需的系统项。
默认 HOME / TMPDIR 指向本次新建的临时目录（取真实路径，调用方 TMPDIR 经过软链也一样）；Mac 上另传 CFFIXED_USER_HOME 指同一个假家
（Electron 不看 HOME），--real-home 时不传。POSIX 的 --real-home 改回调用窗口的 HOME，
Windows 还把 USERPROFILE、APPDATA、LOCALAPPDATA、TEMP、TMP 和 TMPDIR 改回调用窗口的值。
不是 --real-home 的现场里再放一个假 claude：PATH 最前面是现场自己的 bin/
（--env PATH= 给了也排在它后面），claude 起一次退 97、报 FAKE-CLAUDE-BLOCKED，
CLAUDE_CONFIG_DIR 指现场里一个空目录（--env 显式给的照旧盖过）；--real-home 时这两样都不加。
自己进程里会指到别的仓的 GIT_* 变量（GIT_DIR、GIT_WORK_TREE、GIT_INDEX_FILE、GIT_PREFIX、
GIT_COMMON_DIR、GIT_OBJECT_DIRECTORY、GIT_ALTERNATE_OBJECT_DIRECTORIES）在头一个 git 调用之前去掉，
不往下传。--env 的值会出现在命令原文里，
不要用它传钥匙。子命令输出按换行或 CR 遮完一行再同步写窗口和日志；没换行的半行等到
这一行结束或命令退出才写，test-run 自己被 KILL 时最多可能丢最后半行。命令退出后，
POSIX 上还在飞快写输出的子孙读到它停为止，--secs 管不到；写得慢或不写的不等。
Windows 上写得慢或不写的也不等；持续写的最多读到 --secs 再加 2 秒，到时报警收尾。
起跑前先问本机的守门命令：~/mousecrew/test-run-gate.txt 在、有内容时（一行一个参数，空行和 # 开头的跳过），
排任何队之前起它，后面接 --pid <test-run 的 pid> -- <要跑的命令...>，工作目录照调用处，输出直接进窗口；
它退 0 才往下走，退非 0、起不来、文件读不了打一行警告照常跑；等它的时间不算进 --secs。文件不在就没有这一步。
排队两道：同一个项目（按主线根提交认：不同克隆、不同 worktree 都算；取不到根提交退 git common dir，
不在 git 仓退目录）里、同一个子目录下的同一条命令同时只跑一份（时长记录也按这把钥匙记），
整台机器同时最多跑两个普通名额。
到了（守门、等变异条子之后）就在名额队里挂一个号、从挂号到起命令一直保着它；轮到自己拿名额时，
同项目同命令没人在跑、前面也没有同命令的活号，才两把一起拿、起命令；同命令被占就把名额让给
后面的号、自己的号原地留着，同命令的几份按号先后跑（约定写在 slot_lock 上面那段注释里）。
排不到就一直等、每满 5 分钟报一次在等哪一道、谁占着。
两个普通名额之外还有一道只给小份的快车道：上回跑过且跑了不到一分钟的、没记录时明写
1～12 个测试文件的 node --test 算小份。小份照旧在普通队挂号，另在快车道的队挂一个号；
每一轮轮到它（自己是排在最前面的小份）且快车道空着就直拿快车道起命令，两道都能拿时先拿
快车道；大份只走两个普通名额，快车道空着也不拿。--lane normal 强制走普通道。快车道限时
5 分钟（和 --secs 取小的），到点照到点那套收整棵树，这一条命令下回自动认成大份；
走普通道的小份不受这 5 分钟限制。
这棵树上还有没收完的变异条子（~/.cache/mousecrew-mutate/ 里指进这棵树的）也先等，不占锁、不挂号；
拿到两把锁、占位行写完以后再核一次，期间另一发变异动手了两把都放、重新挂号从头排；
MOUSECREW_MUTATE_TAG 指的那张是自己的，不等。
排队不计入 --secs。日志头在「测的版本」下另记三行：测的树（工作区此刻含没提交改动的树号，
不在 git 仓不打）、起跑时负载（loadavg / 核数 / 交换区）和排队用了几秒（守门、等变异条子、两道锁合起来），
还有一行走的哪道、为什么（快车道：上回 N 秒 / node --test N 份；普通道：上回 N 秒 / 大份 / --lane normal）。
每份跑完（不管走哪道、退几）把这一次跑了几秒记进名额目录的 duration-<同项目同命令钥匙>，
一把钥匙一份，14 天没更新的顺手清掉。
MOUSECREW_MUTATE_CLOCK 给了一个文件时（mutate 起命令时带），守门之前往里写 queued、排完写 running
（排队中收到 TERM / HUP 也先写 running，再照这个信号退），
mutate 的 --timeout 只算不在 queued 的时间；写不了打一行警告照跑。日志留在本次临时目录里：过了删 home、tmp、
bin、claude，没过整份留着；
TEST_RUN_LOG_ONLY=1 时不管红绿都只留 run.log（变异命令用它），这一项只给 test-run
自己读、不进命令的环境。每次跑完顺手扫一遍本机临时目录下 test-run 自己建的现场
（mousecrew-test-run-*）：跑完的红现场整份最多留最新 10 份，更早的只留 run.log；
只读日志尾巴并确认是这份现场自己的收尾，未完成的不计数，本次自己的现场不剥。
run.log 满一天没动过只留 run.log，满七天整个删；删不动的跳过，不影响这次的退出码和输出。名额锁放在固定目录：POSIX 用 /tmp/mousecrew-test-run-slots/，
Windows 用用户目录的 .cache/mousecrew-test-run-slots；不跟 TMPDIR 走，排名额的挂号文件也在那儿；
MOUSECREW_TEST_RUN_SLOT_DIR 可以换成别的目录（给测试用）。
test-run 不安装 npm、pytest 等项目工具；命令必须已经在 PATH 上。工具本身需要真实 HOME 配置时用 --real-home。
"""
import argparse
import hashlib
import json
import os
import queue
import re
import selectors
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from lib.contractlib import ToolError  # noqa: E402
from lib.proctree import stop_tree, windows_child_birth  # noqa: E402
from lib.runlocks import (FAST_LOCK_NAME, GIT_ENV, MUTATE_CLOCK_ENV, MUTATE_TAG_ENV, SLOT_COUNT,  # noqa: E402
                          WindowsLocks, clean_env, held, in_tree, list_marks, lock_dir,
                          locks_for_platform, occupies_tree, occupant, remember, same_path,
                          slot_directory, tree_top, write_clock)
from lib.safe_output import mask_keys, run_masked  # noqa: E402
from lib.windows_command import prepare_windows_command  # noqa: E402
from lib.windows_private_dir import make_private_dir  # noqa: E402

UNKNOWN_SUMMARY = '（没认出汇总行，去日志里找）'
SUMMARY_PATTERNS = [
    re.compile(r'^[ℹ#]\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b'),
    re.compile(r'^\s*(?:Test Files|Tests|Snapshots|Time)\s+'),
    re.compile(r'^\s*Ran all test suites'),
    re.compile(r'^=+\s+.*\b(?:passed|failed|error|errors|skipped|xfailed|xpassed)\b.*=+$'),
    re.compile(r'^(?:ok|FAIL)\s+\S+'),
    re.compile(r'^test result: (?:ok|FAILED)\.'),
    re.compile(r'^\s*✓ built in\b'),
]
ENV_NAME = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')
LOG_ONLY_ENV = 'TEST_RUN_LOG_ONLY'
SCENE_PREFIX = 'mousecrew-test-run-'
SCENE_DIRS = ('home', 'tmp', 'bin', 'claude')
SCENE_OTHER_DIRS = ('mousecrew-test-run-locks', 'mousecrew-test-run-slots')
SCENE_LOG_ONLY_SECONDS = 24 * 3600
SCENE_DELETE_SECONDS = 7 * 24 * 3600
SCENE_FAILED_KEEP = 10
GATE_FILE = '~/mousecrew/test-run-gate.txt'

# 快车道的两个阈值只给测试调：限时（默认 5 分钟）和「上回跑多久以内算小份」（默认 60 秒）
FAST_SECONDS_ENV = 'MOUSECREW_TEST_RUN_FAST_SECONDS'
SMALL_SECONDS_ENV = 'MOUSECREW_TEST_RUN_SMALL_SECONDS'
FAST_SECONDS_DEFAULT = 300.0
SMALL_SECONDS_DEFAULT = 60.0
# 小份历史在名额目录放 14 天：没更新过的顺手清
HISTORY_KEEP_SECONDS = 14 * 24 * 3600


def live(text, error=False):
    stream = sys.__stderr__ if error else sys.__stdout__
    stream.write(mask_keys(text))
    stream.flush()


class MaskedTee:
    def __init__(self, log):
        self.log = log
        self.pending = b''
        self.parts = []

    def feed(self, chunk):
        self.pending += chunk
        lines = self.pending.splitlines(keepends=True)
        if lines and not lines[-1].endswith((b'\n', b'\r')):
            self.pending = lines.pop()
        else:
            self.pending = b''
        for line in lines:
            self._write(line)

    def finish(self):
        if self.pending:
            self._write(self.pending)
            self.pending = b''

    def _write(self, raw):
        text = mask_keys(raw.decode('utf-8', 'replace'))
        self.parts.append(text)
        self.log.write(text)
        self.log.flush()
        sys.__stdout__.write(text)
        sys.__stdout__.flush()

    def text(self):
        return ''.join(self.parts)


def stamp():
    return time.strftime('%m-%d %H:%M:%S')


def parse_seconds(value):
    try:
        seconds = float(value)
    except (TypeError, ValueError):
        raise argparse.ArgumentTypeError('要是正数') from None
    if seconds <= 0 or seconds != seconds or seconds == float('inf'):
        raise argparse.ArgumentTypeError('要是正数')
    return seconds


def parse_args(argv):
    if '--' not in argv:
        if any(arg in ('-h', '--help') for arg in argv):
            print(__doc__)
            return None
        raise ToolError('test-run：要跑的命令写在 -- 后面')
    cut = argv.index('--')
    command = argv[cut + 1:]
    if not command:
        raise ToolError('test-run：要跑的命令写在 -- 后面')
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument('--secs', type=parse_seconds, default=1800.0)
    parser.add_argument('--env', action='append', default=[])
    parser.add_argument('--lane', choices=['normal'], default=None,
                        help='--lane normal 强制走普通道（不走快车道）')
    parser.add_argument('--real-home', action='store_true')
    parser.add_argument('-h', '--help', action='store_true')
    args = parser.parse_args(argv[:cut])
    if args.help:
        print(__doc__)
        return None
    extras = {}
    for item in args.env:
        if '=' not in item:
            raise ToolError('test-run：--env 后面要跟 名=值')
        name, value = item.split('=', 1)
        if not ENV_NAME.fullmatch(name):
            raise ToolError('test-run：--env 的名字无效：%s' % name)
        extras[name] = value
    return args, extras, command


def repo_identity(cwd):
    env = clean_env()

    def git(*args):
        run = subprocess.run(['git', '-C', cwd, *args], capture_output=True, text=True,
                             errors='replace', env=env)
        return run.stdout.strip() if run.returncode == 0 else None

    root = git('rev-list', '--first-parent', '--max-parents=0', 'HEAD')
    if root:
        return 'project:%s' % root
    if git('rev-parse', '--is-inside-work-tree') is None:
        return 'dir:%s' % os.path.realpath(cwd)
    common = git('rev-parse', '--git-common-dir')
    if not common:
        return 'dir:%s' % os.path.realpath(cwd)
    if not os.path.isabs(common):
        common = os.path.join(cwd, common)
    return 'common:%s' % os.path.realpath(common)


def tested_version(cwd):
    env = clean_env()

    def git(*args):
        run = subprocess.run(['git', '-C', cwd, *args], capture_output=True, text=True,
                             errors='replace', env=env)
        return run.stdout.strip() if run.returncode == 0 else None
    head = git('rev-parse', 'HEAD')
    if head is None:
        return '▶ 测的版本：不在 git 仓里', 0
    branch = git('symbolic-ref', '--short', '-q', 'HEAD') or 'detached'
    dirty = len([line for line in (git('status', '--porcelain') or '').splitlines() if line])
    return '▶ 测的版本：%s（%s）· 没提交的改动：%s' % (head, branch, '%d 个文件' % dirty if dirty else '无'), dirty


def tested_tree(cwd, scene_root):
    env = clean_env()

    def git(*args):
        return subprocess.run(['git', '-C', cwd, *args], capture_output=True, text=True,
                              errors='replace', env=env)

    if git('rev-parse', '--is-inside-work-tree').returncode != 0:
        return None

    def first_line(run):
        error = run.stderr.strip().splitlines()
        return error[0] if error else 'git 退了 %d' % run.returncode

    run = git('rev-parse', '--git-path', 'index')
    if run.returncode != 0:
        return '算不出（%s）' % first_line(run)
    index = run.stdout.strip()
    if not os.path.isabs(index):
        index = os.path.join(cwd, index)
    copy = os.path.join(scene_root, 'index.copy')
    copy_env = dict(env)
    copy_env['GIT_INDEX_FILE'] = copy

    def git_copy(*args):
        return subprocess.run(['git', '-C', cwd, *args], capture_output=True, text=True,
                              errors='replace', env=copy_env)

    try:
        if os.path.exists(index):
            shutil.copyfile(index, copy)
        else:
            run = git_copy('read-tree', 'HEAD')
            if run.returncode != 0:
                return '算不出（%s）' % first_line(run)
        run = git_copy('add', '-A')
        if run.returncode != 0:
            return '算不出（%s）' % first_line(run)
        run = git_copy('write-tree')
        if run.returncode != 0:
            return '算不出（%s）' % first_line(run)
        return run.stdout.strip()
    except OSError as error:
        return '算不出（%s）' % error
    finally:
        for leftover in (copy, copy + '.lock'):
            try:
                os.unlink(leftover)
            except OSError:
                pass


def swap_usage():
    if sys.platform == 'darwin':
        try:
            run = subprocess.run(['/usr/sbin/sysctl', '-n', 'vm.swapusage'],
                                 capture_output=True, text=True, errors='replace', timeout=2)
        except (OSError, subprocess.SubprocessError):
            return None
        if run.returncode != 0:
            return None
        matched = re.search(r'total\s*=\s*([\d.,]+)M.*used\s*=\s*([\d.,]+)M', run.stdout)
        if not matched:
            return None
        return str(int(float(matched.group(2)))), str(int(float(matched.group(1))))
    if sys.platform.startswith('linux'):
        try:
            with open('/proc/meminfo', 'r', encoding='utf-8', errors='replace') as handle:
                meminfo = handle.read()
        except OSError:
            return None
        fields = {}
        for name in ('SwapTotal', 'SwapFree'):
            matched = re.search(r'^%s:\s*(\d+) kB' % name, meminfo, re.M)
            if not matched:
                return None
            fields[name] = int(matched.group(1)) // 1024
        return str(fields['SwapTotal'] - fields['SwapFree']), str(fields['SwapTotal'])
    return None


def load_line():
    cores = os.cpu_count() or 0
    if os.name == 'nt':
        return '▶ 起跑时负载：Windows 不报（%d 核）· 交换区：Windows 不报' % cores
    try:
        load1, load5, load15 = os.getloadavg()
        load = '%.2f %.2f %.2f' % (load1, load5, load15)
    except (AttributeError, OSError):
        load = '读不到 读不到 读不到'
    swap = swap_usage()
    swap_text = '用了 %sM / %sM' % swap if swap else '读不到'
    return '▶ 起跑时负载：%s（%d 核）· 交换区：%s' % (load, cores, swap_text)


SLOT_QUEUE_INDEX = 'queue-index.lock'
SLOT_QUEUE_COUNTER = 'queue-counter'
SLOT_ENTRY_PREFIX = 'queue-'
FAST_ENTRY_PREFIX = 'fast-queue-'
FAST_QUEUE_COUNTER = 'fast-queue-counter'
SLOT_ENTRY_NAME = re.compile(r'^queue-(\d{12})\.wait$')
FAST_ENTRY_NAME = re.compile(r'^fast-queue-(\d{12})\.wait$')
HISTORY_PREFIX = 'duration-'
# 排不到就一直等，这两个数只是「隔多久再试一次」和「隔多久报一次谁占着」，测试里可以调小
LOCK_TRY_SECONDS = 0.1
LOCK_REPORT_SECONDS = 300.0


def slot_occupants(handles):
    occupants = []
    for index, handle in enumerate(handles, 1):
        occupants.append('名额 %d：%s' % (index, occupant(handle)))
    return '；'.join(occupants)


def acquired_line(waited):
    return '▶ %s 排到了（等了 %g 秒）\n' % (stamp(), waited)


def queue_key(cwd, command):
    # 同项目同命令那把锁的名字：同一条命令在任何一棵树的同一个子目录里都是这一个钥匙。
    # 子目录要算进来：npm 这类命令跑什么看工作目录，根目录和 desktop/ 里的同一句是两条命令
    identity = repo_identity(cwd)
    parts = [identity, command]
    if not identity.startswith('dir:'):
        run = subprocess.run(['git', '-C', cwd, 'rev-parse', '--show-prefix'], capture_output=True,
                             text=True, errors='replace', env=clean_env())
        place = run.stdout.strip().rstrip('/') if run.returncode == 0 else ''
        if place:
            parts = [identity, place, command]
    encoded = json.dumps(parts, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    return hashlib.sha256(encoded).hexdigest()[:24]


# ── 名额排队的约定（只写这一处） ──
# 目录：$MOUSECREW_TEST_RUN_SLOT_DIR，没有就是 /tmp/mousecrew-test-run-slots，跟三把名额锁同一处。
# 名额：两个普通名额 slot-1.lock、slot-2.lock，加一个只给小份的快车道 fast-slot.lock；各自
#   flock(LOCK_EX|LOCK_NB)；锁挂在 fd 上，进程没了锁就没了。
# 挂号：queue-<12 位十进制号>.wait，号小的在前。挂号时先 flock(queue-index.lock)，号取「柜台号
#   + 1」——柜台是同一个目录里的 queue-counter（一行十进制数，最后一次发出去的号；取号时顺便
#   把现有最大号也当地板，都不低于它就对了），先把新号换进柜台再建自己的号（open 'x+'）、
#   立刻 flock 拿住它、再放 index 锁；所以看得见的 .wait 一定已经锁上，没有「建好还没锁」的
#   中间态，同一刻挂号也排得出先后，不靠墙钟。test-run 的挂号文件里写着自己的同命令钥匙和
#   一行占位（谁、在哪、什么命令）：第 0 个字节是被锁的那一格（Windows 上别的进程可能读不出），
#   内容从第 1 格写起，读的人跳开第 0 格；旧版 test-run 挂的号没有这一行，照样认号排队。
# 快车道挂号是另一条队：fast-queue-<12 位十进制号>.wait、柜台 fast-queue-counter，形状和规矩
#   跟普通挂号完全一样（同一把 index 锁底下挂、撤、清死人、写同样的钥匙和占位行）。只有小份才挂，
#   大份只挂普通队；快车队里一样的让法：看得出在等同命令的号不占着快车道的位。
# 小份怎么认：名额目录的 duration-<同项目同命令钥匙> 记着这条命令上回跑了几秒（每份跑完都写，
#   快车道到点没收的那份也写——它下回就该认成大份；没到点就被信号停掉的那份不写，旧记录原样留着：
#   它只跑了一截，用时只是下限，手动停掉的大份不能因此下回被认成小份；已经到点、收尾时才收到信号的
#   照写，它跑满了限时）；有记录 ≤ 60 秒算小份，没记录看命令长什么样
#   （node --test 明写 1～12 个测试文件算小份），两个数都能拿 MOUSECREW_TEST_RUN_SMALL_SECONDS /
#   MOUSECREW_TEST_RUN_FAST_SECONDS 调；duration-*.14 天没更新的清掉。认成什么档每一轮在 index
#   锁底下现读历史现算（等同命令期间前一份刚写上的历史照样算进），不是挂号那一刻算一次：
#   这一盘算出来是快车道就有 fast-queue 的号、算出来不是就没有。--lane normal 直接当大份。
# 号只增不减：一个号发出去以后，这个目录里就不再发第二次（目录清空了、柜台也还在）。柜台只
#   换不写：新值先写 <柜台>.new、再 os.replace 换上去，打断只可能发生在换之前或之后，柜台里
#   永远是完整的一行旧号或新号。
# 撤号：拿到名额就删掉自己那个 .wait、关句柄（这一步也在 index 锁底下做，跟扫队互斥）。号不
#   重用，撤的就是自己那个号，所以任何出口（包括异常出口）再按这个路径删也只删得到自己那份；
#   撤过就不再碰它。⛔ 拿句柄关没关、⛔ 拿 inode 对不对当「撤没撤过」的凭据。
# 死活：只看 .wait 上那把自己的锁——试 flock(LOCK_EX|LOCK_NB)：拿得到＝人没了（被 kill -9 /
#   TERM / 整组杀，fd 关掉锁就放掉），拿不到＝活着；不看进程号。清死人的动作也在 index 锁底下做。
# 拿名额：每一轮都在 index 锁底下现扫一遍——排在前面的活号有几个、其中哪些看得出在等同项目
#   同命令。「看得出在等同命令」＝它的挂号里写的钥匙，那把同命令锁这会儿有人拿着，或它前面
#   还有同钥匙的活号。排在前面的号减去在让的号 < 空名额数，才轮到我拿；轮到我了：自己这条
#   命令没人跑、前面也没有同命令的活号，就把空名额和那把同命令锁两把一起拿（都在 index 锁里、
#   都非阻塞），拿到就撤号起命令；同命令被占就把空名额全放回，名额让给后面的号，自己的号原地
#   留着——等同命令的时候不占名额，占着名额的不在等同命令锁。看不出在等什么的活号（旧版的、
#   内容读不出的）照旧算排在前面的号。
# 快车道：小份先试——自己这盘算出来是小份、fast-queue 里排在最前面的不在让的号是自己、
#   且同命令锁和 fast-slot 都拿得到，就把两把一起拿、起命令，把普通队和快车队的号都撤掉；
#   拿不着再看普通队那一条。「在让的号」同普通队的判法（同命令锁有人拿着，或快车队里前面
#   还有同钥匙的活号）；看不出在等什么的活号照旧算排在前面。
# 不认识的文件一律不碰；死人留下的 .wait 由后来的人顺手清掉，不攒着。
# Windows 用用户目录下 .cache 的固定目录，锁用 msvcrt 的一字节锁；撤号和清死人在 index 锁内
# 先关闭挂号句柄再删除，柜台替换时不再有别的读句柄。POSIX 的顺序不变。
def queue_entries(directory, name_re=SLOT_ENTRY_NAME):
    # [(号, 路径)] 按号从小到大；只认给的那一款挂号文件（queue-*.wait / fast-queue-*.wait），
    # 别的名字一律不看
    try:
        names = os.listdir(directory)
    except OSError as error:
        raise ToolError('test-run：名额目录 %s 读不出来：%s' % (directory, error))
    found = []
    for name in names:
        matched = name_re.match(name)
        if matched:
            found.append((int(matched.group(1)), os.path.join(directory, name)))
    found.sort()
    return found


def slot_index(directory, fcntl):
    # 挂号、清死人都在这把锁底下做：看得见的 .wait 一定已经锁上，同号不会撞
    try:
        handle = open(os.path.join(directory, SLOT_QUEUE_INDEX), 'a+', encoding='utf-8')
    except OSError as error:
        raise ToolError('test-run：名额目录 %s 写不进去：%s' % (directory, error))
    fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
    return handle


def _take_entry_locked(directory, fcntl, info, prefix, counter_name, name_re):
    # index 锁已经拿着的前提下挂一个号（排队轮询中途补挂 / 撤快车队号的也走这里——index 锁里
    # ⛔ 再调要 index 的函数：POSIX 的 flock 认 fd，嵌套拿同一把就是自己等自己）
    entries = queue_entries(directory, name_re)
    floor = entries[-1][0] if entries else 0
    number = max(issued_number(directory, counter_name), floor) + 1
    # 柜台只换不写：新值先落到同目录的 .new，再一把换上去。任何一刻被打断，柜台里要么还是
    # 旧的那一行、要么已经是新的那一行——⛔ 空的、半截的（柜台被清空、读回来当 0，旧号就
    # 又发出去了）。写坏的 .new 留着也不认，下一个取号的人直接盖掉它。
    counter_path = os.path.join(directory, counter_name)
    pending = counter_path + '.new'
    try:
        with open(pending, 'w', encoding='utf-8') as counter:
            counter.write('%d\n' % number)
        os.replace(pending, counter_path)
    except OSError as error:
        raise ToolError('test-run：名额目录 %s 写不进去：%s' % (directory, error))
    path = os.path.join(directory, '%s%012d.wait' % (prefix, number))
    try:
        handle = open(path, 'x+', encoding='utf-8')
    except OSError as error:
        raise ToolError('test-run：名额目录 %s 写不进去：%s' % (directory, error))
    try:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            # 第 0 个字节是被锁的那一格，里面不放任何要别人读的东西：Windows 上别的进程
            # 可能读不出它，读的人都跳开这一格（read_entry）。
            handle.seek(0)
            handle.write(' \n' + info)
            handle.flush()
        except OSError:
            pass
        return number, path, handle
    except BaseException as error:
        if os.name == 'nt' or isinstance(error, OSError):
            handle.close()
        if os.name == 'nt':
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass
        raise


def take_queue_entry(directory, fcntl, info='', prefix=SLOT_ENTRY_PREFIX,
                     counter_name=SLOT_QUEUE_COUNTER):
    index = slot_index(directory, fcntl)
    try:
        name_re = FAST_ENTRY_NAME if prefix == FAST_ENTRY_PREFIX else SLOT_ENTRY_NAME
        return _take_entry_locked(directory, fcntl, info, prefix, counter_name, name_re)
    finally:
        index.close()


def issued_number(directory, counter_name=SLOT_QUEUE_COUNTER):
    # 最后一次发出去的号。柜台没了（老目录、或谁把它删了）就回 0，由调用方拿现有最大号当
    # 地板；柜台里是乱码也当没有。谁都不写柜台以外的地方。
    try:
        with open(os.path.join(directory, counter_name), 'r', encoding='utf-8') as counter:
            return int(counter.read().strip() or 0)
    except (OSError, ValueError):
        return 0


def drop_queue_entry(path, handle):
    # 号只增不减，所以这个路径只可能是自己那份：删掉、关掉就完了。⛔ 拿句柄开没开或者 inode
    # 对不对去认「撤没撤过」——unlink 成功到 close 之间被打断时句柄还开着，而号又不会被别人
    # 拿去用，直接删也删不到别人的挂号。
    if os.name == 'nt':
        index = slot_index(os.path.dirname(path), WindowsLocks)
        try:
            handle.close()
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass
        finally:
            index.close()
    else:
        try:
            os.unlink(path)
        except OSError:
            pass
        handle.close()


SLOT_ENTRY_INFO = re.compile(r'^([0-9a-f]{24})\s+(.+)$')


def read_entry(handle):
    # 别人的挂号文件里写了什么。第一个字节是被锁的那一格（Windows 上可能读不出）：跳开它再读。
    # 认得出「<钥匙> <占位行>」就回 (钥匙, 占位行)，内容没有或不是这个样就是旧版的号，回 (None, '')。
    try:
        handle.seek(1)
        text = handle.read()
    except OSError:
        return None, ''
    first = text.lstrip('\n').split('\n', 1)[0].strip()
    matched = SLOT_ENTRY_INFO.match(first)
    if not matched:
        return None, ''
    return matched.group(1), matched.group(2).strip()


def acquire_file(path, fcntl):
    handle = open(path, 'a+', encoding='utf-8')
    try:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        handle.close()
        return None
    return handle


def _drop_entry_locked(path, handle):
    # index 锁已经拿着的前提下撤自己的号：顺序和 drop_queue_entry 一样（POSIX 先删再关、
    # Windows 在 index 锁里先关再删）。拿到名额撤号、中途撤快车队号都走这里。
    if os.name == 'nt':
        handle.close()
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
    else:
        try:
            os.unlink(path)
        except OSError:
            pass
        handle.close()


def _live_entries(directory, fcntl, number, name_re):
    # 排在 number 前面、锁还在的挂号 [(号, 句柄 或 None)]；顺手清掉死人留下的。打开、试锁、
    # 删三步都在 index 锁底下做，跟挂号互斥：清的人看到的挂号，一定是已经锁上了的。
    # Windows 上 .wait 第 0 个字节被锁着时别人连 open 都开不了（PermissionError）：开不了的
    # 也是活号（句柄记 None，读不出内容照旧算「看不出在等什么」挡着），⛔ 当不存在跳过。
    found = []
    for other, path in queue_entries(directory, name_re):
        if other >= number:
            break
        try:
            handle = open(path, 'a+', encoding='utf-8')
        except OSError:
            found.append((other, None))
            continue
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            found.append((other, handle))
            continue
        if os.name == 'nt':
            handle.close()
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass
        else:
            try:
                os.unlink(path)
            except OSError:
                pass
            handle.close()
    return found


def _yield_scan(live_entries, key, commands, fcntl, probed):
    # 排在前面的活号里数出「没在让」的几个。看得出在等同命令的号（它带的钥匙这会儿
    # 有人拿着，或它前面还有同钥匙的活号）不算进去，名额让给后面排着的；看不出在
    # 等什么的活号（旧版的、没写内容的）一律算排在前面的号。回
    # (不在让的号数, 各号的占位行, 我前面最近的同命令号)；probed 跨调用复用这一轮
    # 的同命令锁探测结果。
    ahead = 0
    blockers = []
    same_ahead = None
    seen_keys = set()
    for _other, handle in live_entries:
        e_key, e_desc = (None, '') if handle is None else read_entry(handle)
        if e_key == key and key and same_ahead is None:
            same_ahead = e_desc or '排在前面同命令的挂号'
        probe = probed.get(e_key)
        if probe is None:
            probe = (e_key is not None and commands is not None
                     and held(os.path.join(commands, e_key + '.lock'), fcntl))
            probed[e_key] = probe
        if probe or (e_key is not None and e_key in seen_keys):
            # 看得出在等同命令的号：名额让过去
            continue
        ahead += 1
        blockers.append(e_desc or '看不出在等什么的挂号')
        if e_key is not None:
            seen_keys.add(e_key)
    return ahead, blockers, same_ahead


def poll_entry(directory, fcntl, number, key, commands, paths, fast=None):
    # 在 index 锁底下做一轮完整的「轮到我了吗」：车道这一轮现算（小份判定现读历史）、
    # 扫两条队排在前面的挂号（顺手清掉死人的）、先试快车道再试普通队，拿到的名额和
    # 同命令锁两把一起拿。fast 是 {'number','path','handle','info','path_lock','forced',
    # 'small_seconds','command'} 这只可变的袋子，None 就是不管快车道的调用
    # （command=None 的老调用方）。回 (名额句柄, 同命令句柄, 在等什么, 车道, 车道原话)；
    # 拿到锁时自己的号由调用方在 index 锁外撤（drop_queue_entry）——index 里⛔ 调任何
    # 要 index 的函数：POSIX 的 flock 认 fd，嵌套拿同一把就是自己等自己。
    index = slot_index(directory, fcntl)
    try:
        lane = 'normal'
        lane_reason = '大份'
        cmd_path = os.path.join(commands, key + '.lock') if key else None
        if fast is not None:
            # 每一轮现读历史现算档：等同命令期间前一份写上的历史照样算进；算出来是
            # 快车道就保证自己挂着 fast-queue 的号，不是就把号撤掉。
            lane, lane_reason = decide_lane(fast['command'], directory, key,
                                            fast['forced'], fast['small_seconds'])
            if lane == 'fast' and fast['number'] is None:
                fast['number'], fast['path'], fast['handle'] = _take_entry_locked(
                    directory, fcntl, fast['info'], FAST_ENTRY_PREFIX,
                    FAST_QUEUE_COUNTER, FAST_ENTRY_NAME)
            elif lane != 'fast' and fast['number'] is not None:
                _drop_entry_locked(fast['path'], fast['handle'])
                fast['number'] = fast['path'] = fast['handle'] = None
        live_entries = _live_entries(directory, fcntl, number, SLOT_ENTRY_NAME)
        probed = {}
        ahead, blockers, same_ahead = _yield_scan(live_entries, key, commands, fcntl, probed)
        for _, handle in live_entries:
            if handle is not None:
                handle.close()
        if fast is not None and fast['number'] is not None:
            fast_live = _live_entries(directory, fcntl, fast['number'], FAST_ENTRY_NAME)
            fast_ahead, _, fast_same = _yield_scan(fast_live, key, commands, fcntl, probed)
            for _, handle in fast_live:
                if handle is not None:
                    handle.close()
        else:
            fast_ahead, fast_same = 0, None
        cmd = None
        cmd_block = None
        # 拿到普通名额时回的车道是 'normal'：lane 只是「有没有资格排快车道」，不是本次
        # 拿到哪把锁——拿到哪把写进返回值，--secs 的限时和日志那行都照它走。
        # normal_why 记这轮为什么没走成快车道（能走成的早 return 了）。
        normal_why = lane_reason
        if fast is not None and fast['number'] is not None:
            normal_why = ('同命令的排在快车队前面' if fast_same is not None
                          else '快车道排在第 %d 位' % (fast_ahead + 1) if fast_ahead
                          else '快车道被占着')
        if fast is not None and fast['number'] is not None and fast_ahead == 0 \
                and same_ahead is None and fast_same is None:
            # 快车队轮到我了：先试同命令锁（名额和同命令锁两把一起拿才起命令）
            if key:
                cmd = acquire_file(cmd_path, fcntl)
                if cmd is None:
                    try:
                        with open(cmd_path, 'a+', encoding='utf-8') as handle:
                            cmd_block = occupant(handle)
                    except OSError:
                        cmd_block = '另一份同命令还在跑'
            if key is None or cmd is not None:
                got = acquire_file(fast['path_lock'], fcntl)
                if got is not None:
                    return got, cmd, None, 'fast', lane_reason
        free = []
        for path in paths:
            got = acquire_file(path, fcntl)
            if got is not None:
                free.append(got)
        if ahead < len(free):
            if key:
                if same_ahead is not None:
                    cmd_block = cmd_block or same_ahead
                elif cmd is None:
                    # 锁不在 index 保护下：快车道那一轮没拿到，这一轮可能刚放出来
                    cmd = acquire_file(cmd_path, fcntl)
                    if cmd is not None:
                        cmd_block = None
                    elif cmd_block is None:
                        try:
                            with open(cmd_path, 'a+', encoding='utf-8') as handle:
                                cmd_block = occupant(handle)
                        except OSError:
                            cmd_block = '另一份同命令还在跑'
            if cmd_block is None:
                keep = free[ahead]
                for handle in free:
                    if handle is not keep:
                        handle.close()
                return keep, cmd, None, 'normal', normal_why
        if cmd is not None:
            cmd.close()
        for handle in free:
            handle.close()
        if cmd_block is not None or same_ahead is not None:
            return None, None, ('cmd', cmd_block or same_ahead), lane, lane_reason
        if fast is not None and fast['number'] is not None:
            if fast_same is not None:
                return None, None, ('cmd', fast_same), lane, lane_reason
            if fast_ahead:
                return None, None, ('fast', '快车道排在第 %d 位' % (fast_ahead + 1)), lane, lane_reason
            if held(fast['path_lock'], fcntl):
                return None, None, ('fast', '快车道被占着'), lane, lane_reason
        return None, None, ('slot', blockers), lane, lane_reason
    finally:
        index.close()


def env_seconds(name, default):
    try:
        return float(os.environ.get(name) or default)
    except ValueError:
        return default


NODE_VALUE_FLAGS = {
    '--require', '-r', '--import', '--loader', '--test-reporter', '--test-reporter-destination',
    '--test-concurrency', '--test-timeout', '--watch-path',
    '--test-name-pattern', '--test-only-pattern', '--test-skip-pattern', '--cpu-prof-name',
    '--cpu-prof-dir', '--heap-prof-name', '--heap-prof-dir', '--heap-prof-interval',
    '--diagnostic-dir', '--conditions', '-C', '--input-type', '--inspect-publish-uid',
    '--experimental-sea-config', '--eval', '-e', '--print', '-p', '--icu-data-dir',
    '--snapshot-blob', '--redirect-warnings', '--title',
}


def node_test_file_count(command):
    # node --test 明写了几个测试文件；不是 node --test、或有目录/通配/别的样子 ⇒ None（看不出小份）
    if not command or os.path.basename(command[0]) not in ('node', 'node.exe'):
        return None
    try:
        cut = command.index('--test')
    except ValueError:
        return None
    count = 0
    args = command[cut + 1:]
    index = 0
    while index < len(args):
        arg = args[index]
        if arg.startswith('-'):
            if '=' not in arg and arg in NODE_VALUE_FLAGS:
                index += 1
            index += 1
            continue
        # 明写的是一个个文件：带通配（test/*.test.js）或是个目录的不算数
        if any(char in arg for char in '*?[]{}') or not arg.endswith(('.js', '.mjs', '.cjs')):
            return None
        count += 1
        index += 1
    return count


def duration_path(directory, key):
    return os.path.join(directory, HISTORY_PREFIX + key)


def duration_read(directory, key):
    try:
        stat = os.stat(duration_path(directory, key))
        if time.time() - stat.st_mtime >= HISTORY_KEEP_SECONDS:
            return None
        with open(duration_path(directory, key), 'r', encoding='utf-8') as handle:
            return float(handle.read().strip())
    except (OSError, ValueError):
        return None


def duration_write(directory, key, seconds):
    path = duration_path(directory, key)
    pending = path + '.new'
    try:
        for name in os.listdir(directory):
            if not name.startswith(HISTORY_PREFIX):
                continue
            try:
                if time.time() - os.stat(os.path.join(directory, name)).st_mtime >= HISTORY_KEEP_SECONDS:
                    os.unlink(os.path.join(directory, name))
            except OSError:
                pass
        with open(pending, 'w', encoding='utf-8') as handle:
            handle.write('%.3f\n' % seconds)
        os.replace(pending, path)
    except OSError:
        pass


def decide_lane(command, directory, key, forced_normal, small_seconds):
    # 回 (车道, 原话)：'normal' 只排普通队；'fast' 普通队、快车队都挂。每一轮排队
    # 轮询都现读现算（poll_entry），不是挂号那一刻算一次。
    if forced_normal:
        return 'normal', '--lane normal'
    last = duration_read(directory, key)
    if last is not None:
        if last <= small_seconds:
            return 'fast', '上回 %g 秒' % last
        return 'normal', '上回 %g 秒' % last
    count = node_test_file_count(command)
    if count is not None and 1 <= count <= 12:
        return 'fast', 'node --test %d 份' % count
    return 'normal', '大份'


def slot_lock(cwd, fcntl, command=None, forced_normal=False):
    directory = slot_directory()
    paths = [os.path.join(directory, 'slot-%d.lock' % n) for n in range(1, SLOT_COUNT + 1)]
    fast_path = os.path.join(directory, FAST_LOCK_NAME)
    slot_what = '整台机器同时只跑 %d 份' % SLOT_COUNT
    cmd_what = '同项目同命令同时只跑一份'

    def holders():
        handles = []
        try:
            for path in paths + [fast_path]:
                handles.append(open(path, 'a+', encoding='utf-8'))
            names = ['名额 %d：%s' % (index, occupant(handle)) for index, handle in enumerate(handles[:SLOT_COUNT], 1)]
            names.append('快车道：%s' % occupant(handles[SLOT_COUNT]))
            return '；'.join(names)
        finally:
            for handle in handles:
                handle.close()

    key = ''
    info = ''
    commands = None
    fast = None
    if command is not None:
        commands = lock_dir()
        key = queue_key(cwd, command)
        info = '%s %s %s %s' % (key, time.strftime('%H:%M:%S'), cwd, ' '.join(command))
        # 挂号的这一刻就把自己的同命令锁文件建出来：还没轮到、锁没拿到，归处先在目录里
        open(os.path.join(commands, key + '.lock'), 'a').close()
        # 快车队的号由 poll_entry 按每一轮现算的车道挂上或撤掉
        fast = {'number': None, 'path': None, 'handle': None, 'info': info,
                'path_lock': fast_path, 'forced': forced_normal,
                'small_seconds': env_seconds(SMALL_SECONDS_ENV, SMALL_SECONDS_DEFAULT),
                'command': command}
    number, entry_path, entry = take_queue_entry(directory, fcntl, info)
    start = time.monotonic()
    reported = None
    next_report = start + LOCK_REPORT_SECONDS

    def report(kind, detail):
        # 每满 LOCK_REPORT_SECONDS 报一次、在等哪一道换了也报一次（开始让的那一刻就有一句）
        nonlocal reported, next_report
        now = time.monotonic()
        waited = now - start
        if kind == 'cmd':
            line = ('▶ %s 排队（%s），正在跑的：%s\n' % (stamp(), cmd_what, detail) if reported is None
                    else '▶ %s 还在排（%s，已等 %d 分 %d 秒），正在跑的：%s\n'
                    % (stamp(), cmd_what, int(waited) // 60, int(waited) % 60, detail))
        elif kind == 'fast':
            line = ('▶ %s 排队（%s），正在跑的：%s\n' % (stamp(), detail, holders()) if reported is None
                    else '▶ %s 还在排（%s，已等 %d 分 %d 秒），正在跑的：%s\n'
                    % (stamp(), detail, int(waited) // 60, int(waited) % 60, holders()))
        else:
            tail = '；前面的号：' + '；'.join(detail) if detail else ''
            line = ('▶ %s 排队（%s），正在跑的：%s%s\n' % (stamp(), slot_what, holders(), tail)
                    if reported is None
                    else '▶ %s 还在排（%s，已等 %d 分 %d 秒），正在跑的：%s%s\n'
                    % (stamp(), slot_what, int(waited) // 60, int(waited) % 60, holders(), tail))
        live(line)
        reported = kind
        next_report = now + LOCK_REPORT_SECONDS

    try:
        while True:
            keep, cmd, waiting, lane, lane_reason = poll_entry(
                directory, fcntl, number, key, commands, paths, fast)
            if keep is not None:
                drop_queue_entry(entry_path, entry)
                if fast is not None and fast['number'] is not None:
                    drop_queue_entry(fast['path'], fast['handle'])
                if reported is not None:
                    live(acquired_line(time.monotonic() - start))
                remember(keep, cwd)
                if cmd is not None:
                    remember(cmd, cwd)
                return [lock for lock in (cmd, keep) if lock is not None], lane, lane_reason
            kind, detail = waiting
            if reported is None or reported != kind or time.monotonic() >= next_report:
                report(kind, detail)
            time.sleep(LOCK_TRY_SECONDS)
    except BaseException:
        drop_queue_entry(entry_path, entry)
        if fast is not None and fast['number'] is not None:
            drop_queue_entry(fast['path'], fast['handle'])
        raise


def pending_marks(top, own_tag):
    found = []
    for key, tag, orig, target in list_marks():
        if len(found) >= 3:
            break
        if target and in_tree(target, top) and not same_path(tag, own_tag):
            found.append((tag, orig, target))
    return found


def wait_marks(top, own_tag):
    pending = pending_marks(top, own_tag)
    if not pending:
        return
    start = time.monotonic()
    next_report = start + LOCK_REPORT_SECONDS

    def report(tag, orig, target):
        waited = int(time.monotonic() - start)
        live('▶ %s 先等这棵树上的变异放回去（已等 %d 分 %d 秒）：%s（条子 %s，备份 %s；'
             '没人在打就是上一发没还原完：比一眼备份，放回去或删这两个）\n'
             % (stamp(), waited // 60, waited % 60, target, tag, orig))

    tag, orig, target = pending[0]
    report(tag, orig, target)
    while True:
        time.sleep(LOCK_TRY_SECONDS)
        pending = pending_marks(top, own_tag)
        if not pending:
            return
        now = time.monotonic()
        if now >= next_report:
            report(*pending[0])
            next_report = now + LOCK_REPORT_SECONDS


def gate_argv(path):
    try:
        with open(path, encoding='utf-8') as handle:
            lines = handle.read().splitlines()
    except FileNotFoundError:
        return [], None
    except (OSError, UnicodeDecodeError) as error:
        return [], '读不了：%s' % error
    return [line.strip() for line in lines if line.strip() and not line.strip().startswith('#')], None


def ask_gate(cwd, command):
    path = os.path.expanduser(GATE_FILE)
    argv, problem = gate_argv(path)
    if argv:
        try:
            code = subprocess.run([*argv, '--pid', str(os.getpid()), '--', *command],
                                  cwd=cwd, stdin=subprocess.DEVNULL).returncode
            problem = None if code == 0 else '退 %d' % code
        except (OSError, ValueError) as error:
            problem = '起不来：%s' % error
    if problem:
        live('⚠️ 起跑前的守门命令没跑成（%s），这回没等它就接着跑：%s\n' % (problem, path))


def mark_clock(queued):
    path = os.environ.get(MUTATE_CLOCK_ENV)
    if not path:
        return
    try:
        write_clock(path, queued)
    except OSError as error:
        live('⚠️ 写不了 mutate 的计时文件（%s），这段排队会算进它的 --timeout\n' % error)


def queue_locks(cwd, command, forced_normal=False):
    fcntl = locks_for_platform()
    if fcntl is None:
        live('⚠️ 这个平台没有文件锁，不排队，直接跑\n')
        return [], '', ('normal', '这个平台没有文件锁', None, None)
    own_tag = os.environ.get(MUTATE_TAG_ENV) or ''
    top = tree_top(cwd)
    marks_note = ''
    key = queue_key(cwd, command)

    def check_marks():
        nonlocal marks_note
        if top is None or marks_note:
            return
        try:
            wait_marks(top, own_tag)
        except OSError as error:
            marks_note = ('⚠️ 变异条子目录读不了（%s），没查这棵树上有没有在打的变异\n'
                          % error)

    while True:
        check_marks()
        locks, lane, lane_reason = slot_lock(cwd, fcntl, command, forced_normal)
        if top is None:
            return locks, marks_note, (lane, lane_reason, slot_directory(), key)
        try:
            pending = pending_marks(top, own_tag)
        except OSError as error:
            marks_note = ('⚠️ 变异条子目录读不了（%s），没查这棵树上有没有在打的变异\n'
                          % error)
            return locks, marks_note, (lane, lane_reason, slot_directory(), key)
        if not pending:
            return locks, marks_note, (lane, lane_reason, slot_directory(), key)
        for lock in locks:
            lock.close()
        live('▶ %s 排到了又看到这棵树上有变异，先放掉、等它放回去再从头排\n' % stamp())


class QueueStopped(BaseException):
    def __init__(self, number):
        super().__init__(number)
        self.number = number


def queue_up(cwd, command, forced_normal=False):
    stopped = []

    def stop(number, _frame):
        if not stopped:
            stopped.append(number)
            raise QueueStopped(number)

    watched = [signal.SIGTERM, signal.SIGHUP] if os.name == 'posix' else []
    previous = {}
    try:
        for number in watched:
            previous[number] = signal.signal(number, stop)
        try:
            mark_clock(True)
            ask_gate(cwd, command)
            return queue_locks(cwd, command, forced_normal)
        finally:
            mark_clock(False)
    except QueueStopped as stop_signal:
        mark_clock(False)
        # 计时文件写回 running 以后照原信号死：调用方看到的退法和排队时没装处理器一样
        signal.signal(stop_signal.number, signal.SIG_DFL)
        os.kill(os.getpid(), stop_signal.number)
        raise SystemExit(128 + stop_signal.number)
    finally:
        for number, handler in previous.items():
            signal.signal(number, handler)


def command_line(cwd, env, command):
    assignments = ['%s=%s' % (name, value) for name, value in env.items()]
    words = ['cd', cwd, '&&', 'env', '-i', *assignments, 'nice', '-n', '15', *command]
    return ' '.join(word if word == '&&' else shlex.quote(word) for word in words)


def lowered_priority():
    try:
        os.nice(15)
    except OSError:
        pass


def run_windows_child(command, env, cwd, seconds, output):
    try:
        child = subprocess.Popen(command, cwd=cwd, env=env, stdout=subprocess.PIPE,
                                 stderr=subprocess.STDOUT, creationflags=subprocess.BELOW_NORMAL_PRIORITY_CLASS)
        birth_ticks = windows_child_birth(child)
    except OSError as error:
        output.feed(('test-run：起不来 %s：%s\n' % (command[0], error)).encode())
        output.finish()
        return 127, False, None, False

    chunks = queue.Queue()
    def read_output():
        try:
            while True:
                chunk = child.stdout.read1(65536)
                if not chunk:
                    break
                chunks.put(chunk)
        finally:
            chunks.put(None)

    reader = threading.Thread(target=read_output, daemon=True)
    reader.start()
    forwarded = {'signal': None}
    def forward(number, _frame):
        if forwarded['signal'] is None:
            forwarded['signal'] = number
            if child.poll() is None:
                stop_tree(child.pid, number, child=child, birth_ticks=birth_ticks)

    watched = [signal.SIGINT, signal.SIGTERM, signal.SIGBREAK]
    previous = {number: signal.signal(number, forward) for number in watched}
    deadline = time.monotonic() + seconds
    timed_out = False
    killed = None
    ended = False
    stopped_at = None
    try:
        while True:
            if not timed_out and forwarded['signal'] is None and time.monotonic() >= deadline and child.poll() is None:
                timed_out = True
                killed = stop_tree(child.pid, child=child, birth_ticks=birth_ticks)
            if (timed_out or forwarded['signal'] is not None) and child.poll() is not None:
                if stopped_at is None:
                    stopped_at = time.monotonic()
                elif time.monotonic() - stopped_at >= 1:
                    print('⚠️ 命令已停止，输出管道仍未关闭；停止等待', file=sys.stderr)
                    break
            if not timed_out and forwarded['signal'] is None and child.poll() is not None and time.monotonic() >= deadline + 2:
                print('⚠️ 命令已退出，输出管道仍未关闭；停止等待', file=sys.stderr)
                break
            try:
                chunk = chunks.get(timeout=0.05)
                if chunk is None:
                    ended = True
                else:
                    output.feed(chunk)
            except queue.Empty:
                if not timed_out and forwarded['signal'] is None and child.poll() is not None:
                    break
            if ended and child.poll() is not None:
                break
        code = child.wait()
    finally:
        for number, handler in previous.items():
            signal.signal(number, handler)
    output.finish()
    if forwarded['signal'] is not None:
        return 128 + forwarded['signal'], False, None, not timed_out
    if timed_out:
        return 124, True, killed, False
    return (code if code >= 0 else 128 - code), False, None, False


def run_child(command, env, cwd, seconds, output):
    if os.name == 'nt':
        return run_windows_child(command, env, cwd, seconds, output)
    try:
        child = subprocess.Popen(
            command,
            cwd=cwd,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            preexec_fn=lowered_priority,
        )
    except FileNotFoundError:
        output.feed(('test-run：起不来 %s：命令不存在\n' % command[0]).encode())
        output.finish()
        return 127, False, None, False
    except OSError as error:
        output.feed(('test-run：起不来 %s：%s\n' % (command[0], error)).encode())
        output.finish()
        return 127, False, None, False

    forwarded = {'signal': None}

    def forward(number, _frame):
        if forwarded['signal'] is None:
            forwarded['signal'] = number
            if child.poll() is None:
                stop_tree(child.pid, number, child=child)

    watched = [signal.SIGINT, signal.SIGTERM]
    if hasattr(signal, 'SIGHUP'):
        watched.append(signal.SIGHUP)
    previous = {number: signal.signal(number, forward) for number in watched}
    timed_out = False
    killed = None
    deadline = time.monotonic() + seconds
    selector = selectors.DefaultSelector()
    fd = child.stdout.fileno()
    os.set_blocking(fd, False)
    selector.register(fd, selectors.EVENT_READ)
    try:
        while True:
            now = time.monotonic()
            if not timed_out and forwarded['signal'] is None and now >= deadline:
                timed_out = True
                killed = stop_tree(child.pid, child=child)
            code = child.poll()
            if code is not None:
                while True:
                    try:
                        chunk = os.read(fd, 65536)
                    except BlockingIOError:
                        break
                    if not chunk:
                        break
                    output.feed(chunk)
                break
            wait = 0.05
            if forwarded['signal'] is None and not timed_out:
                wait = max(0, min(wait, deadline - time.monotonic()))
            for key, _ in selector.select(wait):
                try:
                    chunk = os.read(key.fd, 65536)
                except BlockingIOError:
                    continue
                if not chunk:
                    try:
                        selector.unregister(key.fd)
                    except KeyError:
                        pass
                    continue
                output.feed(chunk)
        code = child.wait()
    finally:
        selector.close()
        child.stdout.close()
        for number, handler in previous.items():
            signal.signal(number, handler)
    output.finish()
    if forwarded['signal'] is not None:
        return 128 + forwarded['signal'], False, None, not timed_out
    if timed_out:
        return 124, True, killed, False
    if code < 0:
        return 128 - code, False, None, True
    return code, False, None, False


def summary_lines(text):
    found = []
    for line in text.splitlines():
        if any(pattern.search(line) for pattern in SUMMARY_PATTERNS):
            found.append(line)
    return found[-12:]


def scene_age(path, now):
    # 看 run.log，不看目录本身：没过的现场结尾不删东西，目录时刻停在跑的开始，
    # 跑超过一天的现场刚跑完就会被别的 test-run 当成满一天剥掉。
    try:
        return now - os.stat(os.path.join(path, 'run.log')).st_mtime
    except OSError:
        return None


def scene_failed(path):
    log_path = os.path.join(path, 'run.log')
    try:
        with open(log_path, 'rb') as handle:
            handle.seek(0, os.SEEK_END)
            handle.seek(max(0, handle.tell() - 16384))
            lines = handle.read(16384).decode('utf-8', 'replace').splitlines()
    except OSError:
        return False
    if not lines or lines[-1] != '▶ 日志：%s' % os.path.realpath(log_path):
        return False
    for line in reversed(lines[:-1]):
        match = re.search(r'▶ \d{2}-\d{2} \d{2}:\d{2}:\d{2} 完，退出码 (-?\d+)$', line)
        if match:
            return int(match.group(1)) != 0
    return False


def strip_scene(path):
    for name in SCENE_DIRS:
        shutil.rmtree(os.path.join(path, name), ignore_errors=True)


def sweep_scenes(directory, keep):
    try:
        entries = list(os.scandir(directory))
    except OSError:
        return
    keep = os.path.realpath(keep)
    now = time.time()
    failed = []
    for entry in entries:
        if not entry.name.startswith(SCENE_PREFIX) or entry.name in SCENE_OTHER_DIRS:
            continue
        try:
            if not entry.is_dir(follow_symlinks=False):
                continue
        except OSError:
            continue
        path = entry.path
        age = scene_age(path, now)
        if age is None:
            continue
        if age < SCENE_LOG_ONLY_SECONDS and all(
                os.path.isdir(os.path.join(path, name)) for name in SCENE_DIRS):
            if scene_failed(path):
                failed.append((age, path))
        if os.path.realpath(path) == keep:
            continue
        if age >= SCENE_DELETE_SECONDS:
            shutil.rmtree(path, ignore_errors=True)
        elif age >= SCENE_LOG_ONLY_SECONDS:
            strip_scene(path)
    for _age, path in sorted(failed)[SCENE_FAILED_KEEP:]:
        if os.path.realpath(path) != keep:
            strip_scene(path)


def main():
    parsed = parse_args(sys.argv[1:])
    if parsed is None:
        return 0
    args, extras, command = parsed
    for name in GIT_ENV:
        os.environ.pop(name, None)
    if os.name == 'nt':
        def interrupt_queue(_number, _frame):
            raise KeyboardInterrupt
        signal.signal(signal.SIGBREAK, interrupt_queue)
        lookup_env = dict(os.environ)
        lookup_env.update({name: extras[name] for name in ('PATH', 'PATHEXT') if name in extras})
        command = prepare_windows_command(command, lookup_env)
    log_only = os.environ.get(LOG_ONLY_ENV) == '1'
    cwd = os.getcwd()
    queued_at = time.monotonic()
    locks, marks_note, lane_info = queue_up(cwd, command, args.lane == 'normal')
    lane, lane_reason, history_dir, history_key = lane_info
    waited = time.monotonic() - queued_at
    root = os.path.realpath(tempfile.mkdtemp(prefix='mousecrew-test-run-'))
    if os.name == 'nt' and not args.real_home:
        try:
            make_private_dir(root)
        except ToolError:
            for lock in locks:
                lock.close()
            shutil.rmtree(root, ignore_errors=True)
            raise
    fake_home = os.path.join(root, 'home')
    temp_dir = os.path.join(root, 'tmp')
    os.makedirs(fake_home)
    os.makedirs(temp_dir)
    fake_bin = os.path.join(root, 'bin')
    fake_claude_conf = os.path.join(root, 'claude')
    if not args.real_home:
        os.makedirs(fake_bin)
        os.makedirs(fake_claude_conf)
        claude = os.path.join(fake_bin, 'claude')
        with open(claude, 'w', encoding='utf-8') as handle:
            handle.write('#!/bin/sh\necho "FAKE-CLAUDE-BLOCKED $*" >&2\nexit 97\n')
        os.chmod(claude, 0o755)
        if os.name == 'nt':
            with open(os.path.join(fake_bin, 'claude.cmd'), 'w', encoding='utf-8', newline='\r\n') as handle:
                handle.write('@echo FAKE-CLAUDE-BLOCKED 1>&2\r\n@exit /b 97\r\n')
    real_home = os.environ.get('HOME') or os.path.expanduser('~')
    env = {
        'PATH': os.environ.get('PATH') or '/usr/bin:/bin',
        'HOME': real_home if args.real_home else fake_home,
        'TMPDIR': temp_dir,
        'LANG': 'en_US.UTF-8',
    }
    if sys.platform == 'darwin' and not args.real_home:
        env['CFFIXED_USER_HOME'] = fake_home
    if os.name == 'nt':
        for name in ('SystemRoot', 'WINDIR', 'SystemDrive', 'PATHEXT', 'ComSpec', 'ProgramFiles', 'ProgramFiles(x86)',
                     'ProgramW6432', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE'):
            if name in os.environ:
                env[name] = os.environ[name]
        appdata = os.path.join(fake_home, 'AppData', 'Roaming')
        localappdata = os.path.join(fake_home, 'AppData', 'Local')
        os.makedirs(appdata)
        os.makedirs(localappdata)
        defaults = {'USERPROFILE': fake_home, 'APPDATA': appdata, 'LOCALAPPDATA': localappdata,
                    'TEMP': temp_dir, 'TMP': temp_dir}
        if args.real_home:
            for name in (*defaults, 'HOME', 'TMPDIR'):
                if name in os.environ:
                    env[name] = os.environ[name]
                else:
                    env.pop(name, None)
        else:
            env.update(defaults)
    env.update(extras)
    if not args.real_home:
        env['PATH'] = fake_bin + os.pathsep + env['PATH']
        env.setdefault('CLAUDE_CONFIG_DIR', fake_claude_conf)
    if os.name == 'nt':
        for name in list(env):
            if name.upper() == 'PYTHON_MANAGER_AUTOMATIC_INSTALL':
                del env[name]
        env['PYTHON_MANAGER_AUTOMATIC_INSTALL'] = '0'
    log_path = os.path.join(root, 'run.log')
    version_line, dirty = tested_version(cwd)
    tree_line = tested_tree(cwd, root)
    prelude = [
        '▶ 命令原文（这份 run.log 拷进档案夹 ~/order-archive/<单号>/，交付里不贴）：',
        command_line(cwd, env, command),
        '▶ %s 起' % stamp(),
        version_line,
        *(('▶ 测的树：%s' % tree_line,) if tree_line is not None else ()),
        load_line(),
        '▶ 排队用了 %.1f 秒（不算进 --secs）' % waited,
        '▶ %s：%s' % ('快车道' if lane == 'fast' else '普通道', lane_reason),
    ]
    if args.real_home:
        prelude.append('▶ --real-home：%s使用调用窗口的目录' % ('家和临时目录' if os.name == 'nt' else 'HOME '))
    if marks_note:
        prelude.append(marks_note.rstrip('\n'))
    safe_prelude = mask_keys('\n'.join(prelude) + '\n')
    with open(log_path, 'w', encoding='utf-8') as log:
        log.write(safe_prelude)
        log.flush()
        live(safe_prelude)
        output = MaskedTee(log)
        seconds = args.secs
        if lane == 'fast':
            seconds = min(seconds, env_seconds(FAST_SECONDS_ENV, FAST_SECONDS_DEFAULT))
        started_at = time.monotonic()
        try:
            code, timed_out, killed, signalled = run_child(command, env, cwd, seconds, output)
            # 先发布历史再放锁：等同命令锁的下一份拿锁就照这份写上的历史认档
            if history_dir is not None and not signalled:
                duration_write(history_dir, history_key, time.monotonic() - started_at)
        finally:
            for lock in locks:
                lock.close()
    output_text = output.text()
    if timed_out:
        if lane == 'fast' and seconds < args.secs:
            timeout_line = ('test-run：快车道到 %g 分钟没跑完，已停；这条命令下回自动走普通道，'
                            '要现在重跑加 --lane normal\n' % (seconds / 60.0))
        else:
            timeout_line = 'test-run：到了 %g 秒，收掉 %d 个进程\n' % (seconds, killed or 0)
        with open(log_path, 'a', encoding='utf-8') as log:
            log.write(timeout_line)
        live(timeout_line, error=True)
    summary = summary_lines(output_text)
    ending = [
        '▶ %s 完，退出码 %d' % (stamp(), code),
        '▶ 汇总行（贴进交付「跑过了」）：',
        *(summary or [UNKNOWN_SUMMARY]),
        *(['⚠️ 这份测的树有 %d 个没提交的文件，不能当交审证据：先提交，再在干净的树上重跑' % dirty] if dirty else []),
        '▶ 日志：%s' % log_path,
    ]
    safe_ending = mask_keys('\n'.join(ending) + '\n')
    with open(log_path, 'a', encoding='utf-8') as log:
        log.write(safe_ending)
    live(safe_ending)
    if code == 0 or log_only:
        shutil.rmtree(fake_home, ignore_errors=True)
        shutil.rmtree(temp_dir, ignore_errors=True)
        shutil.rmtree(fake_bin, ignore_errors=True)
        shutil.rmtree(fake_claude_conf, ignore_errors=True)
    sweep_scenes(tempfile.gettempdir(), root)
    return code


if __name__ == '__main__':
    sys.exit(run_masked(main))
