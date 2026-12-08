#!/usr/bin/env python3
"""affected-tests —— 这次改动会牵到哪几份 JS/TS 测试：只跑这几份，不跑全量。

用法：
  mousecrew-tool affected-tests [<仓库目录>] [--base <提交>] [--files <文件> …] [--why <测试文件>] [--list]
                                [--direct [--bundled <目录> …]]
  mousecrew-tool affected-tests [<仓库目录>] --merge <合并提交> [--list]
    仓库目录  默认当前目录
    --base    和谁比，默认远端默认分支（origin/HEAD → origin/main → origin/master）和 HEAD 的分叉点；
              没提交的改动、新建没 add 的文件也算进来
    --files   不看 git，直接给改到的文件（仓库里的相对路径），回放旧单、打变异时用
    --why     打出一条从改到的文件走到这份测试的链，看它为什么被挑上
    --list    只打测试文件，一行一个（拿去接别的命令）；碰上「跑全量」⇒ 什么都不打、原因写标准错误、退 3
    --merge   合并前 main 往前走过时，两边各自绿、合起来可能红的那几份。工作区要正好是这个合并提交、干净。
              第一个父提交就是两个父提交的共同起点 ⇒ 什么都不打。否则打两个方向的交集：
              main 这段改过的测试（含测试目录下的帮手、夹具）∩ 候选改动牵到的；候选改过的测试 ∩ main 这段产品改动牵到的。
              这里不叫全量，全量留给合了以后那一遍：哪一边改了全局的东西或 JS/TS 以外的代码（平常会判跑全量的那些），
              那一边算牵到全部测试，再照上面取交集。
    --direct  只算直接关系：改到的产品文件只往上走一跳（直接引它、写着它路径、扫到它的那些），
              ⛔ 经别的产品文件接着往上走；测试那一侧（测试、测试目录下的帮手、夹具）照旧走到底。
              用在「这份红是不是这次改动直接带出来的」，⛔ 拿它挑交审要跑的测试。不和 --merge 一起用。
    --bundled 只和 --direct 一起用，可给几次：这个目录下的代码打成一整包给测试用（界面那种），
              测试测的就是那一包 ⇒ 改了它顺着引用走到底，不受 --direct 一跳的限制。

  默认打：改到的文件（行首带「· 」）、挑出来的测试（行首两个空格）、能直接贴的命令（走 mousecrew-tool test-run）。
  脚本要名单用 --list，⛔ 解析给人看的这份。
  它说「跑全量」就老实跑全量：改动里有 JS/TS 以外的代码、仓里一份 JS/TS 测试都没有、
  或者动了全局的东西（package.json、锁文件、tsconfig、各家测试框架配置、测试脚本里写着的文件）⇒ 退 3。
  脚本跑之前要先跑 pre 钩子（pretest、pretest:*）的那一层只列文件，不替项目拼命令。

怎么找的（两种线，都从改到的文件往上找「谁用了它」，一层层找到头）：
  1. 代码里的相对引用：require('./x')、require.resolve('./x')、import … from '../y'、import('./z')、
     new URL('./w', import.meta.url)。
     交给 esbuild 的字符串（stdin.contents）里写死的 from './x'、import './x'、@import './x'：带 resolveDir 的文件
     另按这份文件里算得出的 resolveDir 解析（fileURLToPath(new URL('…', import.meta.url))、path.join / resolve(基, '字面量'…)、
     赋给 const 的名字）；按自己的目录、按 resolveDir 都解析不到的，按尾段在同一个包里认，宁多挑。
     import 位置上插值的（from ${…}）不认，名字是字面量另写在文件里的走下面「写着」那条线。
  2. 代码里写着的路径字：'kit/seat/harness-manual.md'、path.join(__dirname, '..', 'kit', 'tools')
     拼出来的那一串、单独一个 'mousecrew-workflow' 这种目录名。只要这串字是改到的文件路径里连着的一段，
     就算这份代码读了它（扫目录、读 md、起 Python 工具都是这样连上的）。指到目录的只认那一层里的文件。
     只有一段的字在仓库里出现超过三处（'src'、'main'、'index.js'、'SKILL.md'），或者是顶层目录名，当常见词不算；
     只有一段、指的是目录的（'pi'、'skills'），要写在 join / resolve 里才算（runner: 'pi' 不是在读 kit/pi）。
     源码里会扫目录的（调了 readdir / glob / walk…）：写在 join / resolve 里的目录名往下认到底，常见词也算；
     带 / 的多段目录路径不写在 join / resolve 里也往下认到底（先写进常量再拼模板串的那种），宁可多挑；
     用 new URL('.' / './' / '../' …, import.meta.url) 指的目录也往下认到底，拼出来是仓库根的不算（扫全仓只认 git ls-files）。
     扫目录的函数写在测试引的 test/ 下帮手里也算；产品代码引的模块里有 readdir 不算。
     测试和 test/ 下的帮手调了 git ls-files 的（execFileSync('git', ['ls-files', …])、命令串里的 git ls-files）
     算读了仓里每一份文件，改了什么都挑上它和用它的测试；后面跟的路径参数不看，一律当全仓。产品代码里调的不算
     （那是在它运行时的仓里列文件，不是在读这个仓）。
  改了样式（.css）⇒ 不穿过把 .css 换成空的测试帮手（打包时 onResolve({ filter: /\\.css$/ }) 或 { '.css': 'empty' }）；
  从样式往外第一步是「被代码 import 进打包」的那些测试，只留会看画面的（测试自己或它引的测试帮手里
  量样式 / 尺寸 / 位置、截图、读样张脚本算出来的 computed.json、写着某份 .css）。入口一般 import 了所有样式，顺着它爬会把一大片读不到样式的测试挑上。
  第一步是「写着」「扫目录」（直接读样式原文）的照挑。
  改了测试文件本身 ⇒ 它自己在里面。测试按名字认：*.test.* / *.spec.*（js/mjs/cjs/ts/tsx/jsx）和
  __tests__/ 下的 JS/TS；test/ 下别的文件是帮手——不列成测试、照样往上传（改它挑得上引它的测试）。
  测试是终点，只往会扫目录的读者那边传（别的测试里写着它的名字不算用了它；把测试文件也扫一遍的算）。
  包边界按离文件最近的 package.json；.vue、.svelte 这类单文件组件当 JS 读。
  只读仓里的文件：符号链接不跟，只靠 git 和读文件，⛔ 写仓里任何东西。

管不到的（所以合了以后那一遍全量要留着）：
  - 路径是运行时拼出来的、源码里一个字都没有的（从配置读、从环境变量读）。
  - 只靠一个常见词连上的（代码里只写了 'SKILL.md'，目录是变量）。
  - 不是 JS 写的读者（Python 工具读别的文件、shell 脚本）：它们读的东西改了，这里只认到「谁起了这个工具」为止。
"""
import argparse
import fnmatch
import json
import os
import posixpath
import re
import shlex
import signal
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from lib.contractlib import ToolError  # noqa: E402
from lib.safe_output import run_masked  # noqa: E402

if hasattr(signal, 'SIGPIPE'):
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)

WALK = re.compile(r'\b(?:readdirSync|readdir|opendir|globSync|glob|walk\w*)\s*\(')
LISTS_REPO = re.compile(r'''['"`](?:ls-files|git\s+ls-files\b[^'"`\n]*)['"`]''')
GIT_COMMAND = re.compile(r'''['"`]git(?:['"`]|\s)''')
LISTED = '扫目录（git ls-files 列全仓）'
TEST_NAME = re.compile(r'\.(?:test|spec)\.(js|mjs|cjs|ts|tsx|jsx)$')
CODE = re.compile(r'\.(js|mjs|cjs|ts|tsx|jsx|vue|svelte)$')
# JS/TS 以外的代码：读不了它们的引用图 ⇒ 跑全量（.md/.json/.css/图片这类数据不算，照路径字那条线认）
FOREIGN_CODE = re.compile(r'\.(py|go|rs|java|rb|sh|bash|zsh|c|cc|cpp|h|hpp|cs|php|swift|kt|kts|scala|lua|pl|pm|ex|exs|zig|gd)$')
STYLE = re.compile(r'\.css$')
# 测试帮手在打包时把 .css 换成空的（onResolve({ filter: /\.css$/ })、loader 里的 { '.css': 'empty' }）：经它跑的测试读不到样式
STUBS_CSS = re.compile(r'''filter:\s*/\\\.css\$/|['"]\.css['"]\s*:\s*['"]empty['"]''')
# 会看画面的测试：量样式 / 尺寸 / 位置、截图、读样张脚本算出来的 computed.json，或者自己写着某份 .css
LOOKS = re.compile(r'getComputedStyle|getBoundingClientRect|elementFromPoint|offset(?:Width|Height|Top|Left)\b|'
                   r'client(?:Width|Height)\b|scroll(?:Width|Height)\b|capturePage|screenshot|\.css\b|computed\.json')
REQ = re.compile(r'''(?:require(?:\.resolve)?\(\s*|from\s+|import\s*\(\s*|import\s+)['"](\.{1,2}/[^'"]+)['"]'''
                 r'''|new\s+URL\(\s*['"](\.{1,2}/[^'"]+)['"]\s*,\s*import\.meta\.url\s*\)''')
DIR_URL = re.compile(r'''new\s+URL\(\s*['"](\.\.?(?:/\.\.?)*/?)['"]\s*,\s*import\.meta\.url\s*\)''')
RESOLVE_DIR = re.compile(r'\bresolveDir\b')
RESOLVE_DIR_VALUE = re.compile(r'''(?:\bresolveDir|(['"])resolveDir\1)\s*:\s*''')
URL_DIR = re.compile(r'''fileURLToPath\(\s*new\s+URL\(\s*['"]([^'"]*)['"]\s*,\s*import\.meta\.url\s*\)\s*\)''')
BINDING = re.compile(r'(?:\b(?:const|let|var)\s+|,\s*)([A-Za-z_$][\w$]*)\s*=(?![=>])\s*')
JOIN = re.compile(r'''\b(?:join|resolve)\(([^()]*)\)''')
LIT = re.compile(r'''['"`]([^'"`\n]{1,200})['"`]''')
PATHLIKE = re.compile(r'^[\w.@+-]+(?:/[\w.@+-]+)*/?$')
SKIP_PARTS = {'node_modules', 'dist', 'build'}
TEST_DIRS = {'test', 'tests', '__tests__'}
# 改了直接跑全量的全局文件：包清单/锁文件、Node 版本、TS/JS 配置、各家测试/构建框架的配置
GLOBAL_FILES = {'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml',
                'pnpm-workspace.yaml', 'bun.lock', 'bun.lockb', '.npmrc', '.nvmrc', '.node-version',
                'jsconfig.json', '.babelrc', '.mocharc', 'mocha.opts'}
GLOBAL_NAMES = re.compile(r'^(tsconfig[^/]*\.json|(?:jest|vitest|vite|mocha|babel|playwright)'
                          r'\.config\.[^/]+|\.mocharc\.[^/]+|babel\.config\.[^/]+)$')
# 脚本里写得出的测试运行器：只有 node --test 敢换通配打命令；
# jest/vitest 按路径过滤、mocha 命令行的文件和 .mocharc 的 spec 是叠加不是替换——都认不准 ⇒ 只列文件
NODE_TEST = re.compile(r'\bnode\s+')


def git(repo, *args):
    r = subprocess.run(['git', '-C', repo, *args], capture_output=True, text=True, encoding='utf-8')
    if r.returncode != 0:
        raise ToolError(f'git {" ".join(args)} 失败：{r.stderr.strip()}')
    return r.stdout


def repo_files(repo):
    out = git(repo, 'ls-files', '-z', '--cached', '--others', '--exclude-standard')
    files = [f for f in out.split('\0') if f]
    kept = []
    for f in files:
        if set(f.split('/')) & SKIP_PARTS:
            continue
        if not os.path.isfile(os.path.join(repo, f)):
            continue
        # 末级和任何一段祖先目录是软链都不跟（指到仓外的不读）
        cur, linked = repo, False
        for seg in f.split('/'):
            cur = os.path.join(cur, seg)
            if os.path.islink(cur):
                linked = True
                break
        if not linked:
            kept.append(f)
    return kept


def default_base(repo):
    for ref in ('origin/HEAD', 'origin/main', 'origin/master'):
        r = subprocess.run(['git', '-C', repo, 'rev-parse', '--verify', '--quiet', ref],
                           capture_output=True, text=True, encoding='utf-8')
        if r.returncode == 0:
            if ref == 'origin/HEAD':
                short = git(repo, 'rev-parse', '--abbrev-ref', 'origin/HEAD').strip()  # 形如 origin/main
                return short if short.startswith('origin/') else 'origin/' + short
            return ref
    raise ToolError('找不到能比的起点（origin/HEAD、origin/main、origin/master 都没有）：给 --base <提交>')


def changed_files(repo, base):
    if base is None:
        base = git(repo, 'merge-base', default_base(repo), 'HEAD').strip()
    tracked = git(repo, 'diff', '--name-only', '-z', base).split('\0')
    untracked = git(repo, 'ls-files', '-z', '--others', '--exclude-standard').split('\0')
    return base, sorted({f for f in tracked + untracked if f})


def is_test_side(f):
    return is_test(f) or bool(TEST_DIRS & set(f.split('/')[:-1]))


def is_test(f):
    if TEST_NAME.search(f):
        return True
    return bool(CODE.search(f)) and '__tests__' in f.split('/')


def package_of(f, pkgs):
    """离 f 最近的 package.json 所在的目录（'根' 写 ''）。"""
    d = posixpath.dirname(f)
    while True:
        if d in pkgs:
            return d
        if not d:
            return ''
        d = posixpath.dirname(d)


def _clean(s):
    s = s.strip()
    if not PATHLIKE.match(s):
        return None
    segs = [p for p in s.rstrip('/').split('/') if p not in ('.', '..', '')]
    return '/'.join(segs) if segs else None


def path_strings(src):
    out = {}
    for m in LIT.finditer(src):
        c = _clean(m.group(1))
        if c:
            out.setdefault(c, False)
    for m in JOIN.finditer(src):
        parts = [p.group(1) for p in LIT.finditer(m.group(1))]
        c = _clean('/'.join(parts)) if parts else None
        if c:
            out[c] = True
    return out


def _resolve(p, fileset):
    for c in (p, p + '.js', p + '.mjs', p + '.cjs', p + '.ts', p + '.tsx', p + '.jsx',
              p + '.vue', p + '.svelte', p + '/index.js', p + '/index.mjs', p + '/index.ts'):
        if c in fileset:
            return c
    return None


def local_requires(f, src, fileset):
    here = posixpath.dirname(f)
    found = []
    for m in REQ.finditer(src):
        spec = m.group(1) or m.group(2)
        c = _resolve(posixpath.normpath(posixpath.join(here, spec)), fileset)
        if c:
            found.append((c, spec))
    return found


def _expr_end(src, i):
    depth, quote, j = 0, None, i
    while j < len(src):
        ch = src[j]
        if quote:
            if ch == '\\':
                j += 1
            elif ch == quote:
                quote = None
        elif ch in '\'"`':
            quote = ch
        elif ch in '([{':
            depth += 1
        elif ch in ')]}':
            if depth == 0:
                break
            depth -= 1
        elif depth == 0 and ch in ',;\n':
            break
        j += 1
    return src[i:j]


def _top_args(text):
    args, i = [], 0
    while True:
        part = _expr_end(text, i)
        args.append(part)
        i += len(part)
        if i >= len(text) or text[i] != ',':
            return args
        i += 1


def _dir_of(expr, here, names):
    e = expr.strip()
    m = re.fullmatch(r'realpathSync\((.*)\)', e, re.S)
    if m:
        return _dir_of(m.group(1), here, names)
    m = URL_DIR.fullmatch(e)
    if m:
        d = posixpath.normpath(posixpath.join(here, m.group(1)))
    elif e == '__dirname':
        return here
    elif re.fullmatch(r'[A-Za-z_$][\w$]*', e):
        return names.get(e)
    else:
        m = re.fullmatch(r'(?:path\.)?(?:join|resolve)\((.*)\)', e, re.S)
        if not m:
            return None
        args = _top_args(m.group(1))
        base = _dir_of(args[0], here, names)
        if base is None:
            return None
        rest = [re.fullmatch(r"""\s*(['"])([^'"]*)\1\s*""", a) for a in args[1:]]
        if not all(rest) or any(r.group(2).startswith('/') for r in rest):
            return None
        d = posixpath.normpath(posixpath.join(base or '.', *(r.group(2) for r in rest)))
    if d == '.':
        return ''
    return None if d.startswith('../') or d == '..' else d


def resolve_dirs(f, src):
    here = posixpath.dirname(f)
    names = {}
    for m in BINDING.finditer(src):
        d = _dir_of(_expr_end(src, m.end()), here, names)
        if d is not None:
            names.setdefault(m.group(1), d)
    dirs = {_dir_of(_expr_end(src, m.end()), here, names) for m in RESOLVE_DIR_VALUE.finditer(src)}
    if 'resolveDir' in names:
        dirs.add(names['resolveDir'])
    return dirs - {None}


def esbuild_requires(f, src, fileset, own, tail_index, pkgs):
    if not RESOLVE_DIR.search(src):
        return []
    dirs = resolve_dirs(f, src)
    own_files = {c for c, _ in own}
    own_specs = {spec for _, spec in own}
    found = set()
    for m in REQ.finditer(src):
        spec = m.group(1)
        if not spec:
            continue
        hits = {_resolve(posixpath.normpath(posixpath.join(d or '.', spec)), fileset) for d in dirs} - {None}
        for c in hits - own_files - {f}:
            found.add((c, f'引用 {spec}（按 resolveDir）'))
        if hits or spec in own_specs:
            continue
        tail = '/'.join(p for p in spec.split('/') if p not in ('.', '..', ''))
        for t in (tail, *(tail + x for x in ('.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'))):
            for c in tail_index.get(t, ()):
                if c != f and (c == t or c.endswith('/' + t)) and package_of(c, pkgs) == package_of(f, pkgs):
                    found.add((c, f'引用 {spec}（按 resolveDir，按尾段认）'))
    return sorted(found)


def code_lines(src):
    """去掉整行的注释：// 开头的行、/* 开头到 */ 为止（*/ 后面的照留）。行尾注释不去：认不准时宁可多挑。"""
    kept, block = [], False
    for line in src.splitlines():
        text = line.lstrip()
        if block:
            if '*/' not in text:
                continue
            block, text = False, text.split('*/', 1)[1]
        elif text.startswith('//'):
            continue
        elif text.startswith('/*'):
            if '*/' not in text[2:]:
                block = True
                continue
            text = text[2:].split('*/', 1)[1]
        kept.append(text)
    return '\n'.join(kept)


def lists_repo(src):
    code = code_lines(src)
    return bool(LISTS_REPO.search(code) and GIT_COMMAND.search(code))


def build_graph(repo, files, pkgs):
    fileset = set(files)
    seg_index = {}
    deep_index = {}
    for f in files:
        segs = f.split('/')
        for i in range(len(segs)):
            seg_index.setdefault('/'.join(segs[i:]), set()).add(f)
            if i < len(segs) - 1:
                seg_index.setdefault('/'.join(segs[i:-1]), set()).add(f)
            for j in range(i + 1, len(segs)):
                deep_index.setdefault('/'.join(segs[i:j]), set()).add(f)
    places = {}
    for f in files:
        segs = f.split('/')
        for k, seg in enumerate(segs):
            places.setdefault(seg, set()).add('/'.join(segs[:k]))
    top_dirs = {f.split('/')[0] for f in files if '/' in f}
    basenames = {f.rsplit('/', 1)[-1] for f in files}
    users = {f: set() for f in files}
    sources = {}
    fixture_sources = {}
    for f in files:
        if not CODE.search(f):
            continue
        try:
            with open(os.path.join(repo, f), encoding='utf-8', errors='ignore') as fh:
                (fixture_sources if '/fixtures/' in f else sources)[f] = fh.read()
        except OSError:
            continue
    # Paths written inside fixtures are data a test reads (fake repos), not files the
    # fixture uses; but a helper kept under fixtures/ still links through its own requires.
    for f, src in fixture_sources.items():
        for c, spec in local_requires(f, src, fileset):
            if c != f:
                users[c].add((f, f'引用 {spec}'))
    requires = {f: local_requires(f, src, fileset) for f, src in sources.items()}
    walks_self = {f: bool(WALK.search(src)) for f, src in sources.items()}
    whole_repo = {f for f, src in sources.items()
                  if (is_test(f) or 'test' in f.split('/')) and lists_repo(src)}
    for f, src in sources.items():
        here = posixpath.dirname(f)
        walks = walks_self[f] or (bool(TEST_NAME.search(f)) and any(
            walks_self.get(c) and 'test' in c.split('/') for c, _ in requires[f]))
        for c, spec in requires[f]:
            if c != f:
                users[c].add((f, f'引用 {spec}'))
        for c, how in esbuild_requires(f, src, fileset, requires[f], seg_index, pkgs):
            users[c].add((f, how))
        if f in whole_repo:
            for target in files:
                if target != f:
                    users[target].add((f, LISTED))
        if walks:
            for m in DIR_URL.finditer(src):
                d = posixpath.normpath(posixpath.join(here, m.group(1)))
                top = '' if d == '.' else d + '/'
                if not top or top.startswith('../'):
                    continue
                for target in files:
                    if target != f and target.startswith(top):
                        users[target].add((f, f"扫目录 '{m.group(1)}'"))
        for s, in_join in path_strings(src).items():
            single = '/' not in s
            if walks and (in_join or not single) and s in deep_index:
                for target in deep_index[s]:
                    if target != f and not (single and package_of(target, pkgs) != package_of(f, pkgs)
                                            and s not in top_dirs):
                        users[target].add((f, f"扫目录 '{s}'"))
            if single and (s in top_dirs or len(places.get(s, ())) > 3):
                continue
            if single and not in_join and s not in basenames:
                continue
            near = posixpath.normpath(posixpath.join(here, s))
            if near in fileset:
                if near != f:
                    users[near].add((f, f"写着 '{s}'"))
                continue
            for target in seg_index.get(s, ()):
                if single and package_of(target, pkgs) != package_of(f, pkgs):
                    continue
                if target != f:
                    users[target].add((f, f"写着 '{s}'"))
    stubs_css = {f for f, src in sources.items() if STUBS_CSS.search(src)}
    return users, sources, requires, stubs_css, whole_repo


def closure(users, start, blocked=frozenset()):
    came = {s: None for s in start}
    stack = list(start)
    while stack:
        x = stack.pop()
        leaf = is_test(x)
        for y, how in users.get(x, ()):
            if leaf and not how.startswith('扫目录'):
                continue
            if y not in came and y not in blocked:
                came[y] = (x, how)
                stack.append(y)
    return came


def chain(came, node):
    out = []
    while came.get(node) is not None:
        prev, how = came[node]
        out.append(f'{node}  ←{how}—  {prev}')
        node = prev
    out.append(f'{node}（改到的）')
    return out


def script_tokens(text):
    try:
        return shlex.split(text, comments=False, posix=True)
    except ValueError:
        return []


def script_file_refs(tokens, pkg, fileset, dirs):
    """测试脚本（含它的 pre*）里写着的仓库文件/目录：改了 ⇒ 跑全量。"""
    out = set()
    for tok in tokens:
        if tok.startswith('-'):
            if '=' not in tok:
                continue
            cand = tok.split('=', 1)[1]
            # --require=./x 这类等号形式认路径；--test-name-pattern=word 这类单字不算
            if not cand or ('/' not in cand and not cand.startswith('.')):
                continue
        else:
            cand = tok
        p = cand[2:] if cand.startswith('./') else cand
        if not PATHLIKE.match(p):
            continue
        joined = posixpath.normpath(posixpath.join(pkg, p)) if p else pkg
        if joined in fileset:
            out.add(joined)
        elif joined in dirs:
            out.add(joined + '/')
    return out


# 引号包着的通配判不准 ⇒ 不认，只列文件
QUOTED_GLOB = re.compile(r"""['"][^'"]*[*?\[][^'"]*['"]""")
# --test 后面的位置参数（测试文件/通配）只许是路径字加通配符；shell 元字符进不来 ⇒ 复合命令认不出
PATHARG = re.compile(r'^[\w.@+*?[\]-]+(?:/[\w.@+*?[\]-]+)*/?$')
# node --test 里见到过的「后面带一个值」的旗子：值不算位置参数
TAKES_VALUE = {'--test-name-pattern', '--test-skip-pattern', '--require', '--import',
               '--loader', '--experimental-loader', '--watch-kill-signal', '--inspect-port',
               '--test-reporter', '--test-reporter-destination', '--test-concurrency',
               '--test-timeout', '--conditions', '--diagnostic-dir', '--heap-prof-dir',
               '--cpu-prof-dir', '--redirect-warnings', '--snapshot-blob',
               '--build-snapshot-config', '--v8-pool-size', '--tls-cipher-list',
               '--network-family-autoselection-attempt-timeout'}


def _node_test_parts(tokens):
    """纯 `node <旗子> --test <参数>` ⇒ ('--test' 的下标, 位置参数下标集)；不是纯单条命令 ⇒ None。

    tokens[0] 必须是 node；--test 前面只许是旗子（含 --require <值> 这类分开写的值）；
    --test 后面把旗子的值从位置参数里摘出去。`&&`、分号、第二个 node ⇒ 不认（复合命令只列文件）。
    """
    if not tokens or tokens[0] != 'node':
        return None
    try:
        ti = tokens.index('--test')
    except ValueError:
        return None
    skip = False
    for i in range(1, ti):
        t = tokens[i]
        if skip:
            skip = False
            continue
        if not t.startswith('-'):
            return None
        if t.endswith('=') or t in TAKES_VALUE:
            skip = True
    values = set()
    for i in range(ti + 1, len(tokens)):
        t = tokens[i]
        if i in values:
            continue
        if not t.startswith('-'):
            continue
        if t.endswith('=') or t in TAKES_VALUE:
            values.add(i + 1)
    pos = [i for i in range(ti + 1, len(tokens))
           if not tokens[i].startswith('-') and i not in values]
    # --test 后面的每个位置参数都得长得像文件/通配路径；含 shell 元字符（&&、|、;、>、<…）⇒ 不认
    for i in pos:
        p = tokens[i][2:] if tokens[i].startswith('./') else tokens[i]
        if not PATHARG.match(p):
            return None
    return ti, pos


def covering_script(entry, rel_files):
    """这一层第一条盖得住这批测试的 test/test:* 脚本 ⇒ (名字, tokens)；盖不住或认不出 ⇒ None。

    只认纯 node --test；位置参数（字面量或通配）拼起来盖得住每一份挑出来的文件才行；
    **、花括号、引号包着的通配判不准 ⇒ 不算盖得住。jest/vitest/mocha、复合命令认不准 ⇒ 不算。
    """
    for name, text in entry['test']:
        tokens = script_tokens(text)
        if _node_test_parts(tokens) is None:
            continue
        if QUOTED_GLOB.search(text):
            continue
        _, pos = _node_test_parts(tokens)
        pats = [tokens[i] for i in pos]
        if not pats:
            continue
        if any('**' in p or '{' in p or '}' in p for p in pats):
            continue
        if all(any(fnmatch.fnmatchcase(f, p) for p in pats) for f in rel_files):
            return name, tokens
    return None


def covering_scripts(entry, rel_file):
    """这一层盖得住这一份测试的全部 test/test:* 脚本 [(名字, tokens)]——找前置钩子用。"""
    out = []
    for name, text in entry['test']:
        if covering_script({'test': [(name, text)]}, [rel_file]):
            out.append((name, covering_script({'test': [(name, text)]}, [rel_file])[1]))
    return out


def substitute(tokens, rel_files):
    """把 --test 后面的通配位置参数换成挑出来的文件；其余参数原样带回去（引号照 shlex 还回去）。"""
    ti, pos = _node_test_parts(tokens)
    glob_pos = {i for i in pos if any(ch in tokens[i] for ch in '*?[')}
    kept = [t for i, t in enumerate(tokens) if i not in glob_pos]
    return ' '.join(shlex.quote(t) for t in kept + sorted(rel_files))


def load_packages(repo, files):
    """目录 -> {'test': [(脚本名, tokens), …], 'ref_files': {脚本里写着的文件}}"""
    fileset = set(files)
    all_dirs = set()
    for f in files:
        d = posixpath.dirname(f)
        while True:
            all_dirs.add(d)
            if not d:
                break
            d = posixpath.dirname(d)
    pkgs = {}
    for f in files:
        if f.rsplit('/', 1)[-1] != 'package.json':
            continue
        d = posixpath.dirname(f)
        try:
            with open(os.path.join(repo, f), encoding='utf-8') as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            continue
        scripts = data.get('scripts') or {}
        entry = {'test': [], 'hooks': {}, 'ref_files': set()}
        for name, text in scripts.items():
            if not isinstance(text, str):
                continue
            if name == 'test' or name.startswith('test:'):
                toks = script_tokens(text)
                hooked = isinstance(scripts.get('pre' + name), str)
                entry['hooks'][name] = hooked
                if hooked:
                    toks += script_tokens(scripts['pre' + name])
                entry['test'].append((name, text))
                entry['ref_files'] |= script_file_refs(toks, d, fileset, all_dirs)
            elif name.startswith('pretest'):
                entry['ref_files'] |= script_file_refs(script_tokens(text), d, fileset, all_dirs)
        pkgs[d] = entry
    return pkgs


def pick(top, graph, changed, hold=frozenset()):
    """改到的这些文件牵到哪些测试：(came, 挑上的测试)。同一份 graph 可以连着挑几回。
    hold 里的文件不走进去：--direct 下改到的产品文件只连到直接用它的那一层。"""
    users, sources, requires, stubs_css, whole_repo = graph
    users = dict(users)
    gone = {f for f in changed if f not in users and not os.path.exists(os.path.join(top, f))}
    for f in gone:
        users[f] = {(r, LISTED) for r in whole_repo}
    start = [f for f in changed if f in users or os.path.exists(os.path.join(top, f))]

    def looks(f, seen):
        if LOOKS.search(sources.get(f, '')):
            return True
        for c, _ in requires.get(f, ()):
            parts = c.split('/')
            if c not in seen and ('test' in parts or 'tests' in parts or '__tests__' in parts):
                seen.add(c)
                if looks(c, seen):
                    return True
        return False

    # 改样式：不穿过把 .css 换成空的帮手；只经「被 import 进打包」才连得上的测试只留会看画面的。
    # 「有没有一条线直接读样式原文」单独走一遍，⛔ 看上面那遍先碰到的是哪条线（集合的顺序每次跑都不一样）
    # import './x.css' 那一串同时也是路径字（「写着」那条线）：import 了这一份的文件，要把 import 语句里的串抹掉以后
    # 源码里还写着这一份，才算直接读它的原文。按每份样式、按这一处写法认，⛔ 按文件的身份认：import 了 A 的模块
    # 直接读 B 是 B 的读者；import 又读同一份的，照样是读者；把 .css 换成空的帮手里写着某份样式的，也是读者
    def reads_text(y, f):
        rest = REQ.sub(' ', sources.get(y, ''))  # 连引号一起抹：留下空引号会让后面的字串错位配对
        return any(c == f or f.endswith('/' + c) for c in path_strings(rest))

    styles = [f for f in start if STYLE.search(f)]
    came_style = closure(users, styles, blocked=stubs_css | hold)
    direct = {}  # 直接读原文的文件 -> (它读的那份样式, 怎么连上的)
    for f in styles:
        imported_by = {y for y, how in users.get(f, ()) if how.startswith('引用')}
        for y, how in sorted(users.get(f, ())):
            if not how.startswith('引用') and (y not in imported_by or reads_text(y, f)):
                direct.setdefault(y, (f, how))
    readers = closure(users, sorted(y for y in direct if y not in hold), blocked=stubs_css | hold)
    readers.update(direct)  # --why 从读者接回它读的那份样式
    came = {k: v for k, v in came_style.items()
            if not is_test(k) or k in readers or looks(k, set())}
    for k, v in readers.items():
        came.setdefault(k, v)  # 帮手把 .css 换成空的、自己又直接读样式：经它的线上面那遍走不到
    for k, v in closure(users, sorted(y for y in direct if y in whole_repo), blocked=hold).items():
        came.setdefault(k, v)
    for k, v in closure(users, [f for f in start if not STYLE.search(f)], blocked=hold).items():
        came.setdefault(k, v)
    picked = sorted(f for f in came if is_test(f) and f not in gone)
    return came, picked


def print_layers(picked, pkgs, cd_prefix):
    # 分组跑：每份测试往上找「有脚本通配盖得住它」的包；一个都盖不住 ⇒ 落回最近的 package.json 那层。
    # 「要先跑前置」按每份测试记：它所有盖得住的脚本里只要有一条带 pre 钩子就算，不看脚本排序。
    by_pkg = {}
    hooked = {}
    for f in picked:
        d = posixpath.dirname(f)
        found = None
        covers = []
        while True:
            entry = pkgs.get(d)
            if entry:
                rel = posixpath.relpath(f, d) if d else f
                cs = covering_scripts(entry, rel)
                if cs:
                    found = d
                    covers = cs
                    break
            if not d:
                break
            d = posixpath.dirname(d)
        key = found if found is not None else package_of(f, pkgs)
        by_pkg.setdefault(key, []).append(f)
        for name, _ in covers:
            if pkgs[key]['hooks'].get(name):
                hooked.setdefault(key, (name, f))
                break
    for d in sorted(by_pkg):
        rel = sorted(posixpath.relpath(f, d) if d else f for f in by_pkg[d])
        entry = pkgs.get(d, {'test': [], 'hooks': {}})
        print(f'\n{"仓库根" if not d else d}/（{len(by_pkg[d])} 份）：')
        if d in hooked:
            name, f = hooked[d]
            print(f'  这一层的 {name}（盖得住 {f}）跑之前要先跑 pre{name}，整层照项目自己的测试命令跑这几份：')
            for f in by_pkg[d]:
                print(f'    {f}')
            continue
        hit = covering_script(entry, rel)
        if hit is None:
            print('  认不出这层的测试命令，照项目自己的测试命令跑这几份：')
            for f in by_pkg[d]:
                print(f'    {f}')
        else:
            print(f'  {cd_prefix(d)}mousecrew-tool test-run -- {substitute(hit[1], rel)}')


def whole_suite_causes(changed, pkgs):
    """改了就牵到全部测试的：(JS/TS 以外的代码, 全局的东西)。全局的东西＝包清单、锁文件、框架配置这类文件名，
    加上任何一层测试脚本里写着的文件或目录（pkgs 是哪棵树的，就按哪棵树的脚本认）。"""
    foreign = [f for f in changed if FOREIGN_CODE.search(f)]
    globbed = sorted({f for f in changed
                      if (f.rsplit('/', 1)[-1] in GLOBAL_FILES
                          or GLOBAL_NAMES.match(f.rsplit('/', 1)[-1]))
                      or any(f == r or (r.endswith('/') and f.startswith(r))
                             for d in pkgs.values() for r in d['ref_files'])})
    return foreign, globbed


def merge_main(top, graph, pkgs, tests, merge, only_list, cd_prefix):
    parents = git(top, 'rev-list', '--parents', '-n', '1', merge).split()
    if len(parents) != 3:
        raise ToolError(f'{merge} 不是两个父提交的合并提交')
    commit, main_head, candidate = parents
    if (git(top, 'rev-parse', 'HEAD^{tree}') != git(top, 'rev-parse', commit + '^{tree}')
            or git(top, 'status', '--porcelain')):
        raise ToolError(f'工作区不是 {commit[:8]} 那棵干净的树：先 git checkout --detach {commit[:8]}，收干净再跑')
    base = git(top, 'merge-base', main_head, candidate).strip()
    if base == main_head:
        if not only_list:
            print(f'第一个父提交 {main_head[:8]} 就是共同起点：候选拉分支以后 main 没动过 ⇒ 没有要补跑的')
        return 0

    def changed(a, b):
        return [f for f in git(top, 'diff', '--name-only', '-z', a, b).split('\0') if f]

    widened = []

    def reached(where, files):
        foreign, globbed = whole_suite_causes(files, pkgs)
        if foreign or globbed:
            why = '、'.join(([f'改了 JS/TS 以外的代码（{", ".join(foreign)}）'] if foreign else [])
                           + ([f'改了全局的东西（{", ".join(globbed)}）'] if globbed else []))
            widened.append((where, why))
            return set(tests)
        return set(pick(top, graph, files)[1]) if files else set()

    main_changed, cand_changed = changed(base, main_head), changed(base, candidate)
    from_main = (reached('main 这段改过的测试那侧', [f for f in main_changed if is_test_side(f)])
                 & reached('候选这段', cand_changed))
    from_cand = (reached('候选改过的测试那侧', [f for f in cand_changed if is_test_side(f)])
                 & reached('main 这段的产品那侧', [f for f in main_changed if not is_test_side(f)]))
    picked = sorted(from_main | from_cand)
    if only_list:
        if picked:
            print('\n'.join(picked))
        return 0
    behind = git(top, 'rev-list', '--count', f'{base}..{main_head}').strip()
    print(f'共同起点 {base[:8]}，main 之后走了 {behind} 个提交（到 {main_head[:8]}），候选 {candidate[:8]}')
    for where, why in widened:
        print(f'{where}{why} ⇒ 这一边算牵到全部测试（{len(tests)} 份）')
    print(f'main 这段改过的测试 ∩ 候选牵到的：{len(from_main)} 份；候选改过的测试 ∩ main 这段产品改动牵到的：{len(from_cand)} 份')
    if not picked:
        print('\n两边交集 0 份 ⇒ 没有要补跑的')
        return 0
    print(f'\n两边交集 {len(picked)} 份：')
    for f in picked:
        print(f'  {f}')
    print_layers(picked, pkgs, cd_prefix)
    return 0


def main(argv):
    parser = argparse.ArgumentParser(
        prog='mousecrew-tool affected-tests',
        description='挑这次改动牵到的 JS/TS 测试（只跑这几份）；认不了明说跑全量退 3。',
        epilog='默认打三段：改到的文件（行首带 ·）、挑上的测试（行首两个空格）、能直接贴的 mousecrew-tool test-run 命令。'
               '脚本要名单用 --list，⛔ 解析给人看的这份。',
    )
    parser.add_argument('repo', nargs='?', default='.', help='仓库目录（默认当前目录）')
    parser.add_argument('--base', default=None, help='和谁比（默认远端默认分支和 HEAD 的分叉点）')
    parser.add_argument('--files', nargs='+', default=None, help='不看 git，直接给改到的文件（仓库相对路径）')
    parser.add_argument('--why', default=None, metavar='测试文件', help='打一条「为什么挑上它」的链')
    parser.add_argument('--list', action='store_true', dest='only_list',
                        help='只打测试文件一行一个；碰上跑全量什么都不打、原因写标准错误、退 3')
    parser.add_argument('--merge', default=None, metavar='合并提交',
                        help='合并前 main 往前走过：两边各自绿、合起来可能红的那几份。不叫全量：哪一边改了全局的东西'
                             '或 JS/TS 以外的代码，那一边算牵到全部测试，再取交集')
    parser.add_argument('--direct', action='store_true',
                        help='只算直接关系：产品文件只往上走一跳，测试那一侧照旧走到底')
    parser.add_argument('--bundled', action='append', default=None, metavar='目录',
                        help='（只和 --direct 一起用，可给几次）这个目录下的代码打成整包给测试用，改了照旧走到底')
    args = parser.parse_args(argv)
    if args.merge is not None and (args.base is not None or args.files is not None or args.why is not None):
        parser.error('--merge 不和 --base / --files / --why 一起用')
    if args.merge is not None and args.direct:
        parser.error('--direct 不和 --merge 一起用')
    if args.bundled is not None and not args.direct:
        parser.error('--bundled 只和 --direct 一起用')

    repo = os.path.abspath(os.path.expanduser(args.repo))
    top = git(repo, 'rev-parse', '--show-toplevel').strip()
    files = repo_files(top)
    dest = os.path.abspath(os.getcwd())

    def cd_prefix(d):
        here = os.path.join(top, d) if d else top
        cd = os.path.relpath(here, dest)
        return f'cd {shlex.quote(cd)} && ' if cd != '.' else ''

    if args.merge is not None:
        pkgs = load_packages(top, files)
        return merge_main(top, build_graph(top, files, pkgs), pkgs, sorted(f for f in files if is_test(f)),
                          args.merge, args.only_list, cd_prefix)
    if args.files is not None:
        changed = sorted(set(args.files))
        label = '给定的文件'
    else:
        base, changed = changed_files(top, args.base)
        label = f'比 {base}'
    if not changed:
        print(f'没有改到的文件（{label}）⇒ 没有要跑的测试')
        return 0

    fileset = set(files)
    all_dirs = set()
    for f in files:
        d = posixpath.dirname(f)
        while True:
            all_dirs.add(d)
            if not d:
                break
            d = posixpath.dirname(d)
    pkgs = load_packages(top, files)
    tests = sorted(f for f in files if is_test(f))


    # 三种「跑全量」：非 JS 代码、仓里没有 JS 测试、全局的东西
    foreign, globbed = whole_suite_causes(changed, pkgs)
    full_reason = None
    if foreign:
        full_reason = f'改了 JS/TS 以外的代码（{", ".join(foreign)}）：它的引用图读不了'
    elif not tests:
        full_reason = '仓里一份认得出的 JS/TS 测试都没有：没法只挑几份'
    elif globbed:
        full_reason = f'改了全局的东西（{", ".join(globbed)}）：所有测试都可能受影响'
    if full_reason is not None:
        print(f'跑全量：{full_reason}', file=sys.stderr if args.only_list else sys.stdout)
        if not args.only_list:
            print(f'改到的（{label}，{len(changed)} 份）：')
            for f in changed:
                print(f'  · {f}')
            layers = [(d, name) for d in sorted(pkgs) for name, _ in pkgs[d]['test']]
            if not layers:
                print('\n照项目自己的全量测试命令、经 mousecrew-tool test-run 跑。')
            else:
                print('\n每一层的全量都跑（npm 会先跑它的 pre 钩子）：')
                for d, name in layers:
                    run = 'npm test' if name == 'test' else f'npm run {shlex.quote(name)}'
                    print(f'  {cd_prefix(d)}mousecrew-tool test-run -- {run}')
        return 3

    hold = frozenset()
    if args.direct:
        whole = tuple('' if d == '.' else d + '/' for d in map(posixpath.normpath, args.bundled or ()))
        hold = frozenset(f for f in files if not is_test_side(f) and not f.startswith(whole))
    came, picked = pick(top, build_graph(top, files, pkgs), changed, hold)

    if args.why:
        want = args.why.lstrip('./')
        if want not in came:
            print(f'{want} 没被挑上：从改到的文件顺着两种线都走不到它')
            return 1
        print('\n'.join(chain(came, want)))
        return 0
    if args.only_list:
        print('\n'.join(picked))
        return 0

    print(f'改到的（{label}，{len(changed)} 份）：')
    for f in changed:
        print(f'  · {f}')
    if not picked:
        print('\n没有测试读得到这些改动，不用跑测试')
        return 0
    print(f'\n牵到的测试 {len(picked)}/{len(tests)} 份（--why <测试> 看为什么挑上它）：')
    for f in picked:
        print(f'  {f}')
    print_layers(picked, pkgs, cd_prefix)
    return 0


if __name__ == '__main__':
    sys.exit(run_masked(lambda: main(sys.argv[1:])))
