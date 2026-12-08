"""读合同和仓：contract-check 的【块】读取、scrub-scan 和别的小工具共用这一份。

⛔ 在两个工具里各写一份读合同的规矩：两份会各自漂。搬自开发机上的同名库，
写死机器的东西已经摘掉：base 决议（resolve_base）换成本文件这一个出口，
git 走 core.quotepath=false、非 UTF-8 不崩。块怎么认在 blocklib。
"""
import re
import subprocess


class ToolError(Exception):
    """工具报错：给人看的字，不带 traceback。main 接住它打成一行、退非 0。"""


def git(repo, *args, check=True):
    run = subprocess.run(['git', '-C', repo, '-c', 'core.quotepath=false', *args],
                         capture_output=True, text=True, errors='replace')
    if check and run.returncode != 0:
        raise ToolError('git %s 失败：%s' % (' '.join(args), (run.stderr or run.stdout).strip()))
    return run.stdout


def ref_exists(repo, ref):
    return subprocess.run(['git', '-C', repo, 'rev-parse', '--verify', '--quiet', ref],
                          capture_output=True).returncode == 0


BASE_CANDIDATES = ('origin/HEAD', 'origin/main', 'origin/master', 'main', 'master')


def is_root_commit(repo, head='HEAD'):
    """head 是根提交（新仓的第一个提交，没有父提交）。"""
    return len(git(repo, 'rev-list', '--parents', '-1', head).strip().split()) == 1


def resolve_base(repo, given, head='HEAD'):
    """起点：--base 给的 > origin/HEAD > origin/main > origin/master > 本地 main > 本地 master。
    回 base 提交号；head 就是根提交（新仓第一个提交）回 None。
    认不出任何起点也不是根提交 ⇒ ToolError，让给 --base，不猜。"""
    resolved_head = git(repo, 'rev-parse', head).strip()
    if given:
        base = git(repo, 'merge-base', given, resolved_head).strip()
        if not base or base == resolved_head:
            raise ToolError('%s 和 %s 分不开（候选就是它的全部或更早）' % (given, head))
        return base
    if is_root_commit(repo, resolved_head):
        return None
    for candidate in BASE_CANDIDATES:
        if ref_exists(repo, candidate):
            base = git(repo, 'merge-base', candidate, resolved_head).strip()
            if base:
                return base
    raise ToolError('认不出起点：没有 origin/HEAD、origin/main、origin/master、本地 main / master，'
                    '用 --base <起点> 给')


def section(text, title):
    found = re.search(r'^【' + title + r'】(.*?)(?=^【|\Z)', text, re.S | re.M)
    return found.group(1) if found else ''


EXTRA_LEAD = re.compile(r'另动[：:]')


def block_lines(text):
    """【块】那一节只读两样：【块】那一行是块名（行里「另动：」往后不算），「另动：」往后到行尾是出了块的文件（写在【块】那一行、或单独起一行）。
    节里别的行（「我 grep 了什么」、说明）是给人读的正文，不当块名或另动认：grep 命中、写了不用改的文件不能算准改。
    回 (块名那一段, [另动那几段])。"""
    first, *rest = section(text, '块').split('\n')
    names, *extras = EXTRA_LEAD.split(first, 1)
    extras += [EXTRA_LEAD.split(line, 1)[1] for line in rest if EXTRA_LEAD.match(line.strip())]
    return names, extras


def block_extra_tokens(text):
    """「另动：」后面反引号括着、像路径的名字：出了块、只动一两处的文件。"""
    tokens = (token.split(':')[0].strip() for part in block_lines(text)[1] for token in re.findall(r'`([^`\n]+)`', part))
    return sorted({token for token in tokens if '.' in token or '/' in token})


def footprint(text, files, blocks):
    """合同圈的地方：(点了名的块, 另动的文件, 认不准的短名)。blocks 是这个提交上的 BlockMap。"""
    named, unsure = blocks.named(block_lines(text)[0])
    extra = set()
    for token in block_extra_tokens(text):
        extra.update(token_paths(token, files))
    return named, extra, unsure


def allowed_files(text, files, blocks):
    """合同准许改的文件：【块】点名的块里的文件 + 那几块的分块说明 + 另动的文件。测试另算（联动，各工具自己认）。"""
    named, extra, _ = footprint(text, files, blocks)
    allowed = set(extra)
    for block in named:
        allowed |= blocks.blocks.get(block, set())
        if block in blocks.docs:
            allowed.add(blocks.docs[block])
    return allowed


def token_paths(token, files):
    """一个名字对到仓里哪几份：写全了的路径（含根上的 README.md）只认它本身；带 * 的照通配对整条路径或路径尾巴，* 不跨目录；
    别的按路径尾巴对。开头的 ./ 去掉（根上没扩展名的文件写成 `./x` 才像路径）。"""
    token = token[2:] if token.startswith('./') else token
    if token in files:
        return {token}
    if '*' in token:
        shape = re.compile('(?:.*/)?' + re.escape(token).replace(r'\*', '[^/]*'))
        return {path for path in files if shape.fullmatch(path)}
    return {path for path in files if path.endswith('/' + token)}
