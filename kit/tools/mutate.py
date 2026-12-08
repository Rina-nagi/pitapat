#!/usr/bin/env python3
"""mutate —— 打一发变异：改一处 → 跑测试 → 原样放回去。

  mutate <文件> --from '<原文>' --to '<改成>' [--expect '<正则>'] [--timeout 秒] -- <测试命令…>

  --from / --to  字面量，不是正则。以 @ 开头 = 从那个文件读（引号多的时候用；末尾一个换行不算）。
                 --from 必须在文件里正好出现一次，否则不动手，把命中的行号列出来。
  --expect       测试输出里必须出现的正则，通常是该红的那条测试的名字。不给就只看退出码。
  --timeout      测试命令最多跑几秒（默认 600，0＝不限）。到点 POSIX 先 TERM、5 秒后 KILL 整组，
                 Windows 强收进程树；都判「到点没退」、按没抓到算。命令里的 test-run 排名额的时间不算：
                 起命令时环境里带 MOUSECREW_MUTATE_CLOCK=<临时目录里的计时文件>，test-run 往里报在不在排队，
                 跑完删掉；排过队的话「用时」那行注明排了几秒。

起测试命令时环境里带 TEST_RUN_LOG_ONLY=1：命令用 `mousecrew-tool test-run` 跑的话，
打变异本来就要红，test-run 这一下就只留 run.log，不整份留下现场。

它管的四件事：
  1. 还原用动手前存下的那份字节，不用 git checkout —— 同一个文件里没提交的改动留得住。
  2. 锚点不是正好命中一次就不动手 —— 不会打到同名的另一处。
  3. POSIX 被 TERM / Ctrl-C / 挂断打断、Windows 收到控制台中断时，先还原再走；进程被强收
     来不及还原会留一张条子，下次对同一个文件动手前拦住，告诉你备份在哪。

  4. 测试命令是 `sh -c '… | grep …'` 这种、又没写 pipefail ⇒ 不动手：退出码会是 grep 的，红了也判成没抓到。

跟 test-run 互等（文件在 git 树里才走这条）：写完自己的条子以后、改文件之前——
  · 条子目录里有另一张指进这棵树的条子 ⇒ 删自己的条子、不动手，退 2（同时两发都会看见对方，都退）；
  · 有拿着名额锁、占位行指进这棵树（或还读不出）的 test-run ⇒ 每 0.2 秒再看、等它跑完（拿到
    名额、还没起命令的也算；还在排队、没拿到名额的不等：它排到以后看见这张条子，会自己放掉重排）；
    等的时候被打断 ⇒ 删条子和备份、不动手，退 2；名额锁目录定不出来、
    读不了 ⇒ 写条子之前就退 2，目录还不存在就当没人在跑。
起测试命令时环境里另带 MOUSECREW_MUTATE_TAG=<自己的条子路径>：命令里那个 test-run
认出这张是自己的，不为它等。

它不管的：测试本来是不是绿的。红了不等于红在这一发上，所以尽量给 --expect。

测试跑得久时，把 `mousecrew-tool mutate` 放进窗口的后台任务；那段时间文件会一直带着变异。
拿不准有没有文件还带着变异：看 `~/.cache/mousecrew-mutate/`，空的就是都放回去了。

退出码  0 抓到了：测试红了（给了 --expect 的话，输出里还得有它）
        1 没抓到：测试还是绿的，或者红了但输出里没有 --expect
        2 没有判定：没动手 / 被打断 / 测试命令没跑起来
        3 还原后和动手前不一样 —— 马上去看
"""
import argparse
import hashlib
import os
import queue
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from lib.contractlib import ToolError  # noqa: E402
from lib.proctree import posix_group_exists, posix_group_has_live, signal_group, stop_tree, windows_child_birth  # noqa: E402
from lib.runlocks import (MUTATE_CLOCK_ENV, MUTATE_TAG_ENV, clock_queued, held, in_tree,  # noqa: E402
                          list_marks, locks_for_platform, mark_paths, marks_directory, occupant_line,
                          occupies_tree, SLOT_LOCK_NAMES, slot_directory, tree_top)
from lib.safe_output import mask_keys, run_masked  # noqa: E402
from lib.windows_command import prepare_windows_command  # noqa: E402

WAIT_TRY_SECONDS = 0.2
WAIT_REPORT_SECONDS = 300.0


def read_occupant(path):
    try:
        handle = open(path, 'a+', encoding='utf-8')
    except OSError:
        return None
    try:
        handle.seek(0)
        lines = handle.read().splitlines()
    except OSError:
        return None
    finally:
        handle.close()
    return occupant_line(lines)


def test_run_in_tree(top, directory):
    fcntl = locks_for_platform()
    if fcntl is None:
        return None
    for name in SLOT_LOCK_NAMES:
        path = os.path.join(directory, name)
        if not held(path, fcntl):
            continue
        line = read_occupant(path)
        if line is None or occupies_tree(line, top):
            return line or '另一份还在跑'
    return None


def wait_for_test_run(top, directory, interrupted):
    start = time.monotonic()
    next_report = start + WAIT_REPORT_SECONDS
    first = True
    while True:
        if interrupted():
            return True
        blocking = test_run_in_tree(top, directory)
        if blocking is None:
            return interrupted()
        now = time.monotonic()
        if first or now >= next_report:
            waited = int(now - start)
            sys.__stdout__.write(mask_keys(f'▶ {time.strftime("%m-%d %H:%M:%S")} 先等这棵树上的 test-run 跑完再动手'
                  f'（已等 {waited // 60} 分 {waited % 60} 秒）：{blocking}\n'))
            sys.__stdout__.flush()
            first = False
            next_report = now + WAIT_REPORT_SECONDS
        time.sleep(WAIT_TRY_SECONDS)


def literal(v):
    if not v.startswith('@'):
        return v.encode()
    with open(v[1:], 'rb') as f:
        b = f.read()
    return b[:-1] if b.endswith(b'\n') else b


def one_line(b, n=60):
    s = b.decode(errors='replace').strip().split('\n')[0]
    return s if len(s) <= n else s[:n] + '…'


def tree(d):
    """这棵树此刻的样子：(有改动的文件名单, 和 HEAD 的差的指纹)。不在 git 里回 None。"""
    def git(*a):
        return subprocess.run(['git', '-C', d, *a], capture_output=True)
    if git('rev-parse', '--is-inside-work-tree').returncode != 0:
        return None
    names = git('status', '--porcelain=v1', '-z').stdout.decode(errors='replace')
    return set(names.split('\0')) - {''}, hashlib.sha256(git('diff', 'HEAD').stdout).hexdigest()


def red_spots(text, limit=3):
    """红的测试各红在测试文件哪一行：从 node --test 的输出里挑出名字、第一个测试文件位置、报错头一行、expected / actual。"""
    lines = text.splitlines()
    start = 0
    for k, l in enumerate(lines):
        if l.strip().startswith('✖ failing tests'):
            start = k + 1
    spots = []
    k = start
    while k < len(lines) and len(spots) < limit:
        m = re.match(r'\s*✖ (.+?)(?: \([\d.]+m?s\))?\s*$', lines[k])
        if m and not m.group(1).startswith('failing tests'):
            loc = msg = None
            vals = []
            for s2 in lines[k + 1:k + 60]:
                if re.match(r'\s*✖ ', s2):
                    break
                if loc is None:
                    mm = re.search(r'([^\s(/]+\.test\.[mc]?[jt]s):(\d+)', s2)
                    if mm:
                        loc = f'{mm.group(1)}:{mm.group(2)}'
                if msg is None and re.search(r'Error\b', s2):
                    msg = s2.strip()[:110]
                if re.match(r'\s*(expected|actual):', s2) and len(vals) < 2:
                    vals.append(s2.strip()[:70])
            spots.append((m.group(1)[:90], loc, msg, vals))
        k += 1
    return spots


def failing_part(text):
    """--expect 只在红的那几行里找：✖ / not ok 开头的行，加上 node --test 收尾「✖ failing tests」以下那一段。
    收尾那段只列最底层的子测试，红了的父测试只在正文里有一行 ✖，所以正文的红行也算。
    都认不出来回 None（调用方退回整段输出、判定里注明）。整段里找会认上绿的那行 ✔。"""
    lines = text.splitlines()
    red = [l for l in lines if re.match(r'\s*(✖|not ok\b)', l)]
    for k, l in enumerate(lines):
        if l.strip().startswith('✖ failing tests'):
            red += lines[k + 1:]
            break
    return '\n'.join(red) if red else None


def main():
    st = {'sig': None, 'child': None, 'timeout': False, 'birth_ticks': None, 'stop_at': None, 'killed': False}
    stopping = threading.Lock()

    def on_sig(n, _frame):
        # 不在这里抛异常：只记一笔、把测试进程收走，让主流程自己走到还原。
        again = st['sig'] is not None
        st['sig'] = n
        if st['child'] is not None:
            if os.name == 'nt':
                if st['child'].poll() is None and stopping.acquire(blocking=False):
                    stop_tree(st['child'].pid, child=st['child'], birth_ticks=st['birth_ticks'])
            else:
                if st['stop_at'] is None:
                    st['stop_at'] = time.monotonic()
                if again:
                    st['killed'] = True
                signal_group(st['child'].pid, signal.SIGKILL if again else signal.SIGTERM)

    watched = [signal.SIGINT, signal.SIGTERM]
    if hasattr(signal, 'SIGHUP'):
        watched.append(signal.SIGHUP)
    if hasattr(signal, 'SIGBREAK'):
        watched.append(signal.SIGBREAK)
    if os.name == 'nt':
        for s in watched:
            signal.signal(s, on_sig)

    argv = sys.argv[1:]
    if '--' not in argv:
        if any(arg in ('-h', '--help') for arg in argv):
            print(__doc__)
            return 0
        print(__doc__, file=sys.stderr)
        return 2
    cut = argv.index('--')
    if any(arg in ('-h', '--help') for arg in argv[:cut]):
        print(__doc__)
        return 0
    if not argv[cut + 1:]:
        print(__doc__, file=sys.stderr)
        return 2
    cmd = argv[cut + 1:]
    ap = argparse.ArgumentParser(add_help=False)
    ap.add_argument('file')
    ap.add_argument('--from', dest='frm', required=True)
    ap.add_argument('--to', required=True)
    ap.add_argument('--expect')
    ap.add_argument('--timeout', type=float, default=600)
    a = ap.parse_args(argv[:cut])
    shells = {'sh', 'bash', 'zsh', 'dash'}
    shell_name = os.path.basename(cmd[0])
    if os.name == 'nt' and shell_name.lower().endswith('.exe'):
        shell_name = shell_name[:-4].lower()
    if (len(cmd) >= 3 and shell_name in shells and cmd[1] == '-c'
            and '|' in cmd[2] and 'pipefail' not in cmd[2]):
        print('没动手：测试命令是 shell -c 里带管道，退出码是管道最后一段的，测试红了也会被判成没抓到'
              '。要筛输出用 --expect；真要管道就在脚本里写 set -o pipefail。')
        return 2
    if os.name == 'nt':
        cmd = prepare_windows_command(cmd, os.environ)

    path = os.path.realpath(a.file)
    try:
        with open(path, 'rb') as f:
            orig = f.read()
    except OSError as error:
        if os.name != 'nt':
            raise
        raise ToolError('mutate：文件读不了 %s：%s' % (path, error)) from None
    frm, to = literal(a.frm), literal(a.to)

    # 条子先看、锚点后看：文件还带着上一发的变异时，锚点多半已经对不上了，
    # 先报「锚点没命中」会把人引去改锚点。
    bak, tag = mark_paths(path)
    try:
        marks = list_marks()
    except OSError as error:
        print(f'没动手：条子目录读不了 {marks_directory()}：{error}', file=sys.stderr)
        return 2
    if os.name == 'nt' and st['sig'] is not None:
        print('⏹ 被打断了，没有动手')
        return 2
    if os.path.exists(bak):
        try:
            with open(bak, 'rb') as f:
                left = f.read()
        except OSError as error:
            if os.name != 'nt':
                raise
            raise ToolError('mutate：备份读不了 %s：%s' % (bak, error)) from None
        if left != orig:
            print(f'没动手：上一发没还原完，这个文件可能还带着变异。\n'
                  f'  备份（上一发动手前的样子）：{bak}\n'
                  f'  先比一眼：diff {bak} {path}\n'
                  f'  要放回去：cp {bak} {path}\n'
                  f'  文件其实是好的（手动还原过又接着改了）：rm {bak} {tag}')
            return 2
        if os.name == 'nt' and st['sig'] is not None:
            print('⏹ 被打断了，没有动手')
            return 2
        os.remove(bak)
        if os.path.exists(tag):
            os.remove(tag)
    for m_key, m_tag, m_orig, m_target in marks:
        if m_tag != tag:
            print(f'⚠️ 另一个文件还留着没还原完的条子：{m_target or m_tag}'
                  f'（备份 {m_orig}）')

    if not frm or frm == to:
        print('没动手：--from 是空的，或者和 --to 一样。')
        return 2
    def line_of(pos):
        return orig[:pos].count(b'\n') + 1

    hits, i = [], orig.find(frm)
    while i != -1:
        hits.append(i)
        i = orig.find(frm, i + len(frm))
    if len(hits) != 1:
        print(f'没动手：锚点「{one_line(frm)}」命中 {len(hits)} 次，要正好 1 次。')
        for h in hits[:10]:
            print(f'  第 {line_of(h)} 行')
        return 2
    at = hits[0]

    if os.name != 'nt':
        for s in watched:
            signal.signal(s, on_sig)

    before = tree(os.path.dirname(path))
    if os.name == 'nt' and st['sig'] is not None:
        print('⏹ 被打断了，没有动手')
        return 2

    top = tree_top(os.path.dirname(path))
    slots = None
    if top is not None:
        try:
            slots = slot_directory(create=False)
        except ToolError as error:
            print(f'没动手：{error}', file=sys.stderr)
            return 2
        try:
            os.listdir(slots)
        except FileNotFoundError:
            pass
        except OSError as error:
            print(f'没动手：名额锁目录读不了 {slots}：{error}', file=sys.stderr)
            return 2

    writing = marks_directory()
    try:
        os.makedirs(marks_directory(), exist_ok=True)
        writing = bak
        with open(bak, 'xb' if os.name == 'nt' else 'wb') as f:
            f.write(orig)
            f.flush()
            os.fsync(f.fileno())
        writing = tag
        with open(tag, 'x' if os.name == 'nt' else 'w') as f:
            f.write(path + '\n')
    except OSError as error:
        if os.name != 'nt':
            raise
        raise ToolError('mutate：备份或条子写不进 %s：%s' % (writing, error)) from None
    if os.name == 'nt' and st['sig'] is not None:
        os.remove(tag)
        os.remove(bak)
        print('⏹ 被打断了，没有动手')
        return 2

    if top is not None:
        try:
            pending = [(m_tag, m_orig, m_target) for m_key, m_tag, m_orig, m_target in list_marks()
                       if m_tag != tag and m_target and in_tree(m_target, top)]
        except OSError as error:
            pending = None
            list_error = error
        if pending is None:
            os.remove(tag)
            os.remove(bak)
            print(f'没动手：条子目录读不了 {marks_directory()}：{list_error}', file=sys.stderr)
            return 2
        if pending:
            m_tag, m_orig, m_target = pending[0]
            os.remove(tag)
            os.remove(bak)
            print(f'没动手：这棵树上还有一发变异没放回去：{m_target}'
                  f'（条子 {m_tag}，备份 {m_orig}；在打就等它打完再来，'
                  '没人在打就是上一发没还原完：比一眼备份，放回去或删这两个）')
            return 2
        if wait_for_test_run(top, slots, lambda: st['sig'] is not None):
            os.remove(tag)
            os.remove(bak)
            print('⏹ 被打断了，没有动手')
            return 2

    print(f'── 动手：{a.file}:{line_of(at)}  「{one_line(frm)}」→「{one_line(to)}」', flush=True)
    out, rc, err, t0 = [], None, None, time.time()
    queued_total = 0.0
    try:
        fd, clock = tempfile.mkstemp(prefix='mousecrew-mutate-clock-')
        os.close(fd)
    except OSError as error:
        clock = None
        print(f'⚠️ 建不了计时文件（{error}），命令里 test-run 排队的时间会算进 --timeout', file=sys.stderr)
    try:
        with open(path, 'wb') as f:
            f.write(orig[:at] + to + orig[at + len(frm):])
        if st['sig'] is None:
            try:
                p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                     env={**os.environ, 'TEST_RUN_LOG_ONLY': '1', MUTATE_TAG_ENV: tag,
                                          **({MUTATE_CLOCK_ENV: clock} if clock is not None else {})},
                                     start_new_session=os.name == 'posix')
                if os.name == 'nt':
                    st['birth_ticks'] = windows_child_birth(p)
            except OSError as e:
                err = str(e)
            else:
                st['child'] = p
                if st['sig'] is not None:
                    if os.name == 'nt':
                        if stopping.acquire(blocking=False):
                            stop_tree(p.pid, child=p, birth_ticks=st['birth_ticks'])
                    else:
                        st['stop_at'] = time.monotonic()
                        signal_group(p.pid, signal.SIGTERM)

                def on_timeout():
                    if p.poll() is not None or (os.name == 'posix' and st['sig'] is not None):
                        return
                    st['timeout'] = True
                    if os.name == 'nt':
                        if p.poll() is None and stopping.acquire(blocking=False):
                            stop_tree(p.pid, child=p, birth_ticks=st['birth_ticks'])
                    else:
                        st['stop_at'] = time.monotonic()
                        signal_group(p.pid, signal.SIGTERM)

                chunks = queue.Queue()
                def read_output():
                    try:
                        while True:
                            chunk = p.stdout.read1(65536)
                            if not chunk:
                                break
                            chunks.put(chunk)
                    finally:
                        chunks.put(None)
                threading.Thread(target=read_output, daemon=True).start()
                ended_at = None
                output_closed = False
                active, last = 0.0, time.monotonic()
                while True:
                    now = time.monotonic()
                    if clock is not None and clock_queued(clock):
                        queued_total += now - last
                    else:
                        active += now - last
                    last = now
                    if a.timeout > 0 and not st['timeout'] and active >= a.timeout:
                        on_timeout()
                    if (os.name == 'posix' and st['stop_at'] is not None and not st['killed']
                            and time.monotonic() - st['stop_at'] >= 5):
                        if posix_group_exists(p.pid):
                            signal_group(p.pid, signal.SIGKILL)
                            st['killed'] = True
                    if p.poll() is not None:
                        if output_closed:
                            break
                        if ended_at is None:
                            ended_at = time.monotonic()
                        elif time.monotonic() - ended_at >= 1:
                            print('⚠️ 测试进程已退出，输出管道仍未关闭；停止等待并还原', file=sys.stderr)
                            break
                    try:
                        chunk = chunks.get(timeout=0.05)
                    except queue.Empty:
                        continue
                    if chunk is None:
                        output_closed = True
                        continue
                    out.append(chunk)
                    sys.stdout.write(chunk.decode(errors='replace'))
                    sys.stdout.flush()
                rc = p.wait()
                if os.name == 'posix' and st['stop_at'] is not None:
                    while not st['killed'] and posix_group_exists(p.pid):
                        if time.monotonic() - st['stop_at'] >= 5:
                            signal_group(p.pid, signal.SIGKILL)
                            st['killed'] = True
                            break
                        time.sleep(0.05)
                    if st['killed']:
                        deadline = time.monotonic() + 2
                        while True:
                            live = posix_group_has_live(p.pid)
                            if live is not True or time.monotonic() >= deadline:
                                break
                            time.sleep(0.05)
                        if live is not False:
                            print('⚠️ 没法确认收干净了', file=sys.stderr)
    finally:
        if st['child'] is not None and st['child'].poll() is None:
            if os.name == 'nt':
                if stopping.acquire(blocking=False):
                    stop_tree(st['child'].pid, child=st['child'], birth_ticks=st['birth_ticks'])
            else:
                signal_group(st['child'].pid, signal.SIGKILL)
        same = False
        try:
            with open(path, 'wb') as f:
                f.write(orig)
                f.flush()
                os.fsync(f.fileno())
            with open(path, 'rb') as f:
                same = f.read() == orig
            if same:
                os.remove(tag)
                os.remove(bak)
        except OSError as error:
            same = False
            print(f'🔴 还原失败：{error}；备份仍在 {bak}', file=sys.stderr)
        if clock is not None:
            try:
                os.remove(clock)
            except OSError as error:
                print(f'⚠️ 计时文件删不掉 {clock}：{error}', file=sys.stderr)

    after = tree(os.path.dirname(path))
    text = b''.join(out).decode(errors='replace')

    if not same:
        code, verdict = 3, f'🔴 没法判：文件没放回去。备份还在 {bak}'
    elif st['sig'] is not None:
        code, verdict = 2, f'⏹ 被打断了（信号 {st["sig"]}），没有判定'
    elif st['timeout']:
        code, verdict = 1, (f'⏱ 到点没退（{a.timeout:g} 秒），按没抓到算：变异多半让测试进程退不出去。'
                            '要它算数，让该红的断言在退出之前就红（直接查那样东西本身、收尾把它清掉）')
    elif err is not None or rc in (126, 127):
        code, verdict = 2, f'⏹ 测试命令没跑起来（{err or "退出码 %d" % rc}），没有判定'
    elif rc < 0:
        code, verdict = 2, f'⏹ 测试进程被信号 {-rc} 杀了，没有判定'
    elif rc == 0:
        code, verdict = 1, '🟢 没抓到：变异在，测试照样绿'
    elif a.expect and not re.search(a.expect, failing_part(text) or text, re.M):
        code, verdict = 1, f'🟡 红了（退出码 {rc}），但红的那几行里没有 /{a.expect}/ —— 多半红在别处（它要是出现在绿的那几行，说明那条照样过了）'
    elif a.expect:
        scope = '红的那几行里' if failing_part(text) is not None else '整段输出里（认不出哪几行是红的）'
        code, verdict = 0, f'✅ 抓到了：红了（退出码 {rc}），{scope}有 /{a.expect}/。名字对上 ≠ 红在该红的断言上，对一下下面「红在」'
    else:
        code, verdict = 0, f'✅ 红了（退出码 {rc}）。没给 --expect，红在哪一条看上面的输出'

    print('── mutate ' + '─' * 40)
    print(f'判定    {verdict}')
    if rc not in (0, None) and st['sig'] is None and not st['timeout']:
        spots = red_spots(text)
        for i, (name, loc, msg, vals) in enumerate(spots):
            print(('红在    ' if i == 0 else '        ') + f'✖ {name}')
            print(f'          {loc or "（没认出测试文件的行号，看上面的输出）"}' + (f'  {msg}' if msg else ''))
            for v in vals:
                print(f'          {v}')
        if not spots:
            print('红在    （输出里没认出「✖ 测试名」，看上面的输出）')
    print('还原    ' + ('✅ 和动手前一个字节不差' if same else '🔴 和动手前不一样'))
    if before is None or after is None:
        print('工作树  （不在 git 里，没看）')
    elif before == after:
        print('工作树  ✅ 和动手前一样')
    else:
        print('工作树  ⚠️ 和动手前不一样（文件放回去了，多出来的是测试命令留的）')
        for x in sorted(after[0] - before[0]):
            print(f'          多了  {x}')
        for x in sorted(before[0] - after[0]):
            print(f'          少了  {x}')
        if after[0] == before[0]:
            print('          名单没变，内容变了：git diff 看一眼')
    queued_note = f'（其中 test-run 排队 {queued_total:.1f} 秒，不算进 --timeout）' if queued_total >= 0.05 else ''
    print(f'用时    {time.time() - t0:.1f} 秒{queued_note}')
    return code


if __name__ == '__main__':
    sys.exit(run_masked(main))
