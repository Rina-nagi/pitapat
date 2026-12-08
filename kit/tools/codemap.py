#!/usr/bin/env python3
"""codemap：现场扫一个 git 仓库，说清每个 JS/TS 源码文件有多大、导出什么、引用了谁、被谁引用。

用法：
  mousecrew-tool codemap <仓库目录> [路径前缀 …]

只读：只跑 `git rev-parse` / `git ls-files`，再读文件；不写任何文件、不存缓存，每次现扫。
它是正则扫的，不是真的语法解析，局限见 --help。
"""

import json
import os
import posixpath
import re
import signal
import subprocess
import sys
import time
import unicodedata
from bisect import bisect_right

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from lib.contractlib import ToolError  # noqa: E402
from lib.safe_output import run_masked  # noqa: E402

# 输出接 head 时，管子断了就安静退出；Windows 没有 SIGPIPE，有才设（import 不崩）
if hasattr(signal, 'SIGPIPE'):
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)

HELP = """\
codemap —— 现场扫一个 git 仓库：每个源码文件多大、导出什么、引用了谁、被谁引用

用法：
  codemap <仓库目录> [路径前缀 …]          默认：按目录列出每个文件一行
  codemap <仓库目录> --who <文件>           这个文件导出什么、引用了谁、被谁引用（反向边），各列全
  codemap <仓库目录> --top N [路径前缀 …]   最大的 N 个文件（按行数）
  codemap <仓库目录> --cycles [路径前缀 …]  列出互相引用 / 成环的文件组，每组给一条具体环路
  codemap -h | --help                       看这段说明

扫哪些文件：
  `git -C <仓库> ls-files` 列出的（只看进了 git 的），后缀 .js .mjs .cjs .ts .tsx .jsx；
  路径里有 node_modules/ dist/ build/ 这一段的跳过。
  路径前缀按目录边界比：`src/lib` 只认 src/lib 和 src/lib/…，不认 src/library。
  前缀只缩小「列哪些文件」；「被 N 个引用」和 --who 的反向边永远在整个仓库里找。
  --cycles 带前缀时，列出至少有一个文件落在前缀里的环（环上别的文件可能在前缀外）。

每行长这样（默认 / --top）：
  src/lib/HomeDelivery.js  139行  导出 HomeDelivery  ← 被 3 个引用  → 引 ./HomeQueue ./HomeAttachments …
  - 「→ 引」只列相对路径的引用，写的是源码里的原文；解析不到仓库里文件的标成「?原文」。
  - 不是相对路径的（包、Node 内置）不进每行，合在最后一段「用到的包」「Node 内置」。
  - 「← 无人引用」= 整个仓库里没有别的文件静态引用它（入口、测试，或者死代码，自己判断）。

认哪些导出：
  CommonJS：module.exports = X / module.exports = { a, b } / module.exports.X = / exports.X =
  ESM：export default、export function/class/const/let/var、export { a, b }、export … from、
       TS 的 export type/interface/enum
  default 后面能认出名字的写成 default(名字)；module.exports = 匿名函数 写成 (匿名函数)。
  认不出来的写「?」，⛔ 不猜：比如 module.exports = new Foo()、Object.assign(module.exports, …)；
  文件里还有认不出的导出写法时，在认出来的后面再加一个「?」。一点导出痕迹都没有的写「无导出」。

认哪些引用：
  require('…')、import … from '…'、import '…'、import('…')、export … from '…'
  参数必须是一整个字符串字面量（引号或没有 ${} 的反引号）；拼出来的（'./a' + x、`./${x}`、变量）不算，
  只在 --who 里数一下「动态引用 N 处（没算）」。
  相对路径照 Node 的规则在仓库已跟踪的文件里解析：原样 → 加 .js .mjs .cjs .ts .tsx .jsx .json →
  .js 换成 .ts/.tsx（TS 的写法）→ 目录的 package.json main → 目录/index.*。
  路径后面的 ?query / #hash（vite 的 ?raw 之类）先去掉再解析。

按字面量猜（只在 --who 里）：
  拼路径读它的不算引用边（path.join(ROOT, 'desktop', 'main', 'index.js') 读进 VM、'../../main/index.js' 交给 spawn），
  所以 --who 末尾另扫一遍：同一行里带引号的字面量按顺序拆成路径片段（去掉 . 和 ..），从右往左跟这个文件的路径比，
  最后两节（目录名 + 文件名）都对得上就列；仓库根上的文件只认整串就是它的文件名。已经算成引用边的那一行不重复列。
  这是猜的：同名的别处文件、注释里的路径也会列进来，⛔ 当成「一定在用」。

⚠️ 它是正则扫的，不是语法解析，会漏也会多：
  - 先用一个简单的词法器去掉 // 和 /* */ 注释、把字符串和模板字面量的内容盖掉，再用正则找；
    正则字面量靠前一个符号猜，JSX 正文里的撇号、// 可能让那一行被误判成字符串 / 注释
    （误判最多到行尾，不会吃掉后面的行），那一行里的引用 / 导出就会漏。
  - 只认出现在语句开头（行首或 ; { } 后面）的 import / export，JSX 正文里的「export」这个词不算；
    字符串 / 模板里的代码（测试拿模板拼出来的夹具）一律不算。
  - 会漏：require 被改名或间接调用（const r = require; r('./x')）、require.resolve、
    按路径起的脚本（path.join(__dirname, 'x.js') 交给 spawn / fork）、fs 读出来再 vm 跑的（--who 末尾按字面量猜那段捞回一部分）、
    new URL('./x', import.meta.url)、createRequire、vite/webpack 的路径别名（@/、~）、
    package.json 的 exports / imports 字段、一条 export const 里用括号逗号表达式的多个声明、
    Object.assign / defineProperty 加的导出、大小写和磁盘不一致的路径（Node 在 macOS 上能找到，这里找不到）。
  - 会多：JSX 正文里写成代码样子的 require(…)、自己定义了一个叫 require 的函数。
  - 没跟踪进 git 的文件（构建产物、生成的代码）既不扫也不能当解析目标，引到它们会标「?」。
  - 引用在函数里（延迟加载）还是在文件顶层，这里不区分，--cycles 报出的环要打开文件看是不是加载时就会撞上。

退出码：正常 0；参数错（含不是 git 仓库、--who 的文件不在仓库里、前缀一个文件都没匹配到）2。
"""

SRC_EXTS = ('.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx')
SKIP_DIRS = ('node_modules', 'dist', 'build')
RESOLVE_EXTS = ('.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json')
TS_SWAP = {'.js': ('.ts', '.tsx'), '.jsx': ('.tsx',), '.mjs': ('.mts',), '.cjs': ('.cts',)}

NODE_BUILTINS = set("""
assert async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel
dns domain events fs http http2 https inspector module net os path perf_hooks process punycode
querystring readline repl stream string_decoder sys timers tls trace_events tty url util v8 vm
wasi worker_threads zlib test sqlite sea
""".split())

ID = r'[A-Za-z_$][\w$]*'
NOT_AFTER = r'(?<![\w$.])'   # 前面不能是标识符字符或点（排除 foo.require、module.import 之类）

# 词法器判断 / 是不是正则字面量：前一个有意义的字符在这些里面就当正则
REGEX_PREV_CHARS = set('(,=:[!&|?{};+-*%<>~^')
REGEX_PREV_WORDS = {'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
                    'throw', 'case', 'do', 'else', 'yield', 'await'}


def die(msg):
    raise ToolError('codemap：' + msg + '\n（codemap --help 看用法）')


# ───────────────────────── 词法：去注释、盖字符串 ─────────────────────────

class Masked:
    """masked 和原文等长：注释换成空格、字符串 / 模板 / 正则字面量的内容换成 '_'（换行都保留），
    这样在 masked 上跑正则不会被注释和字符串里的字骗到，位置又能对回原文。
    strings：{开引号位置: (结束位置, 内容或 None)}，模板里带 ${} 的内容记 None（算拼出来的）。"""

    def __init__(self, src):
        self.src = src
        self.n = len(src)
        self.out = list(src)
        self.strings = {}
        self.prev = ''        # 上一个有意义的字符（判断正则用）
        self.prev_word = ''   # prev 是标识符字符时，那个词
        self._code(0, False)
        self.text = ''.join(self.out)

    def _blank(self, a, b, ch):
        out = self.out
        src = self.src
        for k in range(a, min(b, self.n)):
            if src[k] != '\n':
                out[k] = ch

    def _set_prev(self, i):
        c = self.src[i]
        self.prev = c
        if c.isalnum() or c in '_$':
            j = i
            while j >= 0 and (self.src[j].isalnum() or self.src[j] in '_$'):
                j -= 1
            self.prev_word = self.src[j + 1:i + 1]
        else:
            self.prev_word = ''

    def _code(self, i, in_tmpl_expr):
        """扫代码，直到文件尾；在模板 ${…} 里时，扫到配对的 } 返回它的位置。"""
        src, n = self.src, self.n
        depth = 0
        while i < n:
            c = src[i]
            nx = src[i + 1] if i + 1 < n else ''
            if c == '/' and nx == '/':
                j = src.find('\n', i)
                j = n if j < 0 else j
                self._blank(i, j, ' ')
                i = j
                continue
            if c == '/' and nx == '*':
                j = src.find('*/', i + 2)
                j = n if j < 0 else j + 2
                self._blank(i, j, ' ')
                i = j
                continue
            if c in '\'"':
                i = self._quoted(i, c)
                continue
            if c == '`':
                i = self._template(i)
                continue
            if c == '/':
                if self.prev == '' or self.prev in REGEX_PREV_CHARS or self.prev_word in REGEX_PREV_WORDS:
                    j = self._regex_end(i)
                    if j is not None:
                        self._blank(i + 1, j - 1, '_')
                        # 跳过 flags
                        while j < n and (src[j].isalpha()):
                            j += 1
                        self.prev, self.prev_word = 'a', ''
                        i = j
                        continue
            if c == '{':
                depth += 1
            elif c == '}':
                if in_tmpl_expr and depth == 0:
                    return i
                depth -= 1
            if not c.isspace():
                self._set_prev(i)
            i += 1
        return n

    def _quoted(self, i, q):
        src, n = self.src, self.n
        j = i + 1
        buf = []
        while j < n:
            ch = src[j]
            if ch == '\\':
                if j + 1 < n and src[j + 1] != '\n':
                    buf.append(src[j + 1])
                j += 2
                continue
            if ch == q or ch == '\n':
                break
            buf.append(ch)
            j += 1
        closed = j < n and src[j] == q
        end = j + 1 if closed else j
        self._blank(i + 1, j, '_')
        if closed:
            self.strings[i] = (end, ''.join(buf))
        self.prev, self.prev_word = 'a', ''
        return end

    def _template(self, i):
        src, n = self.src, self.n
        j = i + 1
        buf = []
        static = True
        while j < n:
            ch = src[j]
            if ch == '\\':
                if j + 1 < n:
                    buf.append(src[j + 1])
                self._blank(j, j + 2, '_')
                j += 2
                continue
            if ch == '`':
                break
            if ch == '$' and j + 1 < n and src[j + 1] == '{':
                static = False
                self.prev, self.prev_word = '{', ''
                k = self._code(j + 2, True)
                j = k + 1
                continue
            if ch != '\n':
                self.out[j] = '_'
            buf.append(ch)
            j += 1
        end = min(j + 1, n)
        self.strings[i] = (end, ''.join(buf) if static else None)
        self.prev, self.prev_word = 'a', ''
        return end

    def _regex_end(self, i):
        """从 / 开始找正则字面量的结尾（含收尾的 /），同一行里找不到就返回 None（当除号）。"""
        src, n = self.src, self.n
        j = i + 1
        in_class = False
        while j < n:
            ch = src[j]
            if ch == '\\':
                j += 2
                continue
            if ch == '\n':
                return None
            if in_class:
                if ch == ']':
                    in_class = False
            elif ch == '[':
                in_class = True
            elif ch == '/':
                return j + 1 if j > i + 1 else None
            j += 1
        return None


# ───────────────────────── 扫一个文件 ─────────────────────────

RE_REQUIRE = re.compile(NOT_AFTER + r'require\s*\(\s*')
RE_DYN_IMPORT = re.compile(NOT_AFTER + r'import\s*\(\s*')
RE_IMPORT = re.compile(
    NOT_AFTER + r'import\s*(?:type\s+)?'
    r'(?:(?:' + ID + r'|\*\s*as\s+' + ID + r'|\{[^}]*\})'
    r'(?:\s*,\s*(?:\*\s*as\s+' + ID + r'|\{[^}]*\}))?\s*from\s*)?(?=[\'"])')
RE_EXPORT_FROM = re.compile(
    NOT_AFTER + r'export\s+(?:type\s+)?(\*(?:\s*as\s+(' + ID + r'))?|\{([^}]*)\})\s*from\s*(?=[\'"])')

RE_CJS_MAIN = re.compile(NOT_AFTER + r'module\s*\.\s*exports\s*=(?![=>])\s*')
RE_CJS_PROP = re.compile(NOT_AFTER + r'module\s*\.\s*exports\s*\.\s*(' + ID + r')\s*=(?![=>])')
RE_EXPORTS_PROP = re.compile(NOT_AFTER + r'exports\s*\.\s*(' + ID + r')\s*=(?![=>])')
RE_ESM_DEFAULT = re.compile(NOT_AFTER + r'export\s+default\b\s*')
RE_ESM_FUNC = re.compile(NOT_AFTER + r'export\s+(?:declare\s+)?(?:async\s+)?function\b\s*\*?\s*(' + ID + r')')
RE_ESM_CLASS = re.compile(NOT_AFTER + r'export\s+(?:declare\s+)?(?:abstract\s+)?class\s+(' + ID + r')')
RE_ESM_VAR = re.compile(NOT_AFTER + r'export\s+(?:declare\s+)?(?:const|let|var)\s+')
RE_ESM_TS = re.compile(NOT_AFTER + r'export\s+(?:declare\s+)?(?:type|interface|enum|const\s+enum)\s+(' + ID + r')')
RE_ESM_LIST = re.compile(NOT_AFTER + r'export\s*(?:type\s*)?\{([^}]*)\}(?!\s*from\b)')

# 导出痕迹（判断「认不出」还是「没有」）：
#   CommonJS 只算「往 module.exports / exports 上赋值」或「交给 Object.assign / defineProperty」，读它不算；
#   ESM 的 export 只算出现在语句开头的（JSX 正文里的 export 这个词不算）。
RE_TRACE_CJS = re.compile(NOT_AFTER + r'(?:module\s*\.\s*)?exports\b')
RE_TRACE_ASSIGN = re.compile(r'(?:\s*(?:\.\s*' + ID + r'|\[[^\]\n]*\]))*\s*=(?![=>])')
RE_TRACE_ASSIGN_MEMBER = re.compile(r'(?:\s*(?:\.\s*' + ID + r'|\[[^\]\n]*\]))+\s*=(?![=>])')   # 光写 exports 的要带 .X 或 [X]
RE_TRACE_OBJ = re.compile(r'Object\s*\.\s*(?:assign|defineProperty|defineProperties)\s*\(\s*$')
RE_TRACE_ESM = re.compile(NOT_AFTER + r'export\b')


def at_stmt_start(text, pos):
    """pos 前面（跳过空格）是文件头、换行、; { } 才算语句开头。"""
    k = pos - 1
    while k >= 0 and text[k] in ' \t':
        k -= 1
    return k < 0 or text[k] in '\n;{}'


class FileInfo:
    __slots__ = ('path', 'lines', 'size', 'exports', 'refs', 'dynamic', 'unknown_export')

    def __init__(self, path):
        self.path = path
        self.lines = 0
        self.size = 0
        self.exports = []      # [(名字, 行号, 写法)]
        self.refs = []         # [(原文, 行号, 方式, 解析到的路径或 None, 是否相对)]
        self.dynamic = []      # [(行号, 方式)] 拼出来的引用
        self.unknown_export = False


def line_of(starts, pos):
    return bisect_right(starts, pos)


def string_at(m, pos):
    """pos 是开引号位置：返回 (结束位置, 内容) 或 None。"""
    return m.strings.get(pos)


def matching(text, i, open_ch, close_ch):
    """text[i] == open_ch，返回配对的 close_ch 位置（text 已盖掉字符串/注释）。找不到返回 None。"""
    depth = 0
    pairs = {'(': ')', '[': ']', '{': '}'}
    stack = []
    for k in range(i, len(text)):
        ch = text[k]
        if ch in pairs:
            stack.append(pairs[ch])
        elif ch in ')]}':
            if not stack or stack[-1] != ch:
                return None
            stack.pop()
            if not stack:
                return k if ch == close_ch else None
    return None


def split_top(text, a, b):
    """在 text[a:b] 里按最外层逗号切，返回 [(起, 止)]。"""
    parts = []
    depth = 0
    start = a
    for k in range(a, b):
        ch = text[k]
        if ch in '([{':
            depth += 1
        elif ch in ')]}':
            depth -= 1
        elif ch == ',' and depth == 0:
            parts.append((start, k))
            start = k + 1
    parts.append((start, b))
    return parts


RE_OBJ_KEY = re.compile(r'\s*(?:async\s+)?(?:\*\s*)?(?:(?:get|set)\s+(?=[\w$\'"]))?(' + ID + r'|[\'"])')


def object_keys(m, a, b):
    """{ … } 里的键名。a、b 是两个大括号之间的范围。"""
    text, src = m.text, m.src
    keys = []
    for s, e in split_top(text, a, b):
        piece = text[s:e]
        if not piece.strip():
            continue
        st = piece.lstrip()
        off = s + (len(piece) - len(st))
        if st.startswith('...'):
            keys.append('...' + src[off + 3:e].strip()[:30])
            continue
        if st.startswith('['):
            keys.append('[计算键]')
            continue
        km = RE_OBJ_KEY.match(text, s)
        if not km:
            keys.append('?')
            continue
        tok = km.group(1)
        if tok in '\'"':
            got = string_at(m, km.start(1))
            keys.append(got[1] if got else '?')
        else:
            keys.append(tok)
    return keys


def destructure_names(text, a, b):
    """export const { a, b: c, ...d } = … / [a, b] 里绑定出来的名字（粗略）。"""
    inner = text[a:b]
    names = []
    for s, e in split_top(text, a, b):
        piece = text[s:e].strip()
        if not piece:
            continue
        piece = piece.split('=')[0].strip()
        if piece.startswith('...'):
            piece = piece[3:].strip()
        if ':' in piece:
            piece = piece.split(':', 1)[1].strip()
        if piece.startswith('{') or piece.startswith('['):
            names.append('?')
            continue
        if re.fullmatch(ID, piece):
            names.append(piece)
        else:
            names.append('?')
    return names if inner.strip() else []


def scan_cjs_rhs(m, pos):
    """module.exports = 后面是什么。返回 [(名字, 写法)]。"""
    text, src = m.text, m.src
    rest = text[pos:pos + 200]
    if text[pos:pos + 1] == '{':
        close = matching(text, pos, '{', '}')
        if close is None:
            return [('?', 'module.exports = {…}')]
        keys = object_keys(m, pos + 1, close)
        return [(k, 'module.exports = {…}') for k in keys] or [('(空对象)', 'module.exports = {}')]
    fm = re.match(r'(?:async\s+)?function\b\s*\*?\s*(' + ID + r')?', rest)
    if fm:
        return [(fm.group(1) or '(匿名函数)', 'module.exports = function')]
    cm = re.match(r'class\b\s*(' + ID + r')?', rest)
    if cm:
        name = cm.group(1)
        if name == 'extends':
            name = None
        return [(name or '(匿名类)', 'module.exports = class')]
    rm = re.match(r'require\s*\(\s*(?=[\'"`])', rest)
    if rm:
        got = string_at(m, pos + rm.end())
        if got and got[1] is not None:
            return [('转出(' + got[1] + ')', 'module.exports = require(…)')]
        return [('?', 'module.exports = require(…)')]
    lm = re.match(r'(-?[0-9][\w.]*|true|false|null)\s*(?:;|$|\n)', rest)
    if lm:
        return [('(常量 ' + lm.group(1) + ')', 'module.exports = 字面量')]
    if text[pos:pos + 1] in '\'"`':
        got = string_at(m, pos)
        if got and got[1] is not None:
            return [('(字符串常量)', 'module.exports = 字面量')]
    im = re.match(r'(' + ID + r')\s*(?:;|$|\n|\})', rest)
    if im and im.group(1) not in ('new', 'await', 'typeof', 'void', 'true', 'false', 'null'):
        return [(im.group(1), 'module.exports = X')]
    return [('?', 'module.exports = ' + src[pos:pos + 24].split('\n')[0].strip())]


def var_declarators(m, pos):
    """export const 后面的声明名字，pos 指向第一个声明。"""
    text = m.text
    n = len(text)
    names = []
    i = pos
    while True:
        while i < n and text[i] in ' \t\n\r':
            i += 1
        if i >= n:
            break
        ch = text[i]
        if ch in '{[':
            close = matching(text, i, ch, '}' if ch == '{' else ']')
            if close is None:
                names.append('?')
                break
            names.extend(destructure_names(text, i + 1, close))
            i = close + 1
        else:
            idm = re.compile(ID).match(text, i)
            if not idm:
                names.append('?')
                break
            names.append(idm.group(0))
            i = idm.end()
        # 跳过初始化表达式，直到最外层的 , 或 ; 或语句结束的换行
        depth = 0
        last_sig = ''
        nxt = None
        while i < n:
            c = text[i]
            if c in '([{':
                depth += 1
            elif c in ')]}':
                depth -= 1
                if depth < 0:
                    break
            elif depth == 0 and c == ';':
                break
            elif depth == 0 and c == ',':
                nxt = i + 1
                break
            elif depth == 0 and c == '\n':
                k = i
                while k < n and text[k] in ' \t\r\n':
                    k += 1
                follow = text[k:k + 1]
                if last_sig not in ('', '=', ',', '+', '-', '*', '/', '?', ':', '|', '&', '(', '.') \
                        and follow not in (',', '.', '?', ':', '+', '-', '*', '/', '|', '&', ')'):
                    break
            if not c.isspace():
                last_sig = c
            i += 1
        if nxt is None:
            break
        i = nxt
    return names


def scan_file(path, src):
    fi = FileInfo(path)
    fi.size = len(src.encode('utf-8', 'surrogateescape'))
    fi.lines = len(src.splitlines())
    m = Masked(src)
    text = m.text
    starts = [0] + [k + 1 for k, ch in enumerate(src) if ch == '\n']
    ln = lambda p: line_of(starts, p)

    # —— 引用 ——
    seen_spec_pos = set()

    def add_ref(qpos, how, matchpos):
        got = string_at(m, qpos)
        if not got or got[1] is None:
            fi.dynamic.append((ln(matchpos), how))
            return
        end, spec = got
        if how in ('require', 'import()'):
            after = re.match(r'\s*\)', text[end:end + 50])
            if not after:
                fi.dynamic.append((ln(matchpos), how))
                return
        if qpos in seen_spec_pos:
            return
        seen_spec_pos.add(qpos)
        fi.refs.append([spec, ln(matchpos), how, None, None])

    for rx, how in ((RE_REQUIRE, 'require'), (RE_DYN_IMPORT, 'import()')):
        for mm in rx.finditer(text):
            q = mm.end()
            if q < len(text) and text[q] in '\'"`':
                add_ref(q, how, mm.start())
            else:
                fi.dynamic.append((ln(mm.start()), how))
    for mm in RE_IMPORT.finditer(text):
        if at_stmt_start(text, mm.start()):
            add_ref(mm.end(), 'import', mm.start())
    for mm in RE_EXPORT_FROM.finditer(text):
        if at_stmt_start(text, mm.start()):
            add_ref(mm.end(), 'export from', mm.start())

    # —— 导出 ——
    consumed = set()
    exps = fi.exports

    for mm in RE_CJS_MAIN.finditer(text):
        consumed.add(mm.start())
        for name, how in scan_cjs_rhs(m, mm.end()):
            exps.append((name, ln(mm.start()), how))
    for mm in RE_CJS_PROP.finditer(text):
        consumed.add(mm.start())
        exps.append((mm.group(1), ln(mm.start()), 'module.exports.X ='))
    for mm in RE_EXPORTS_PROP.finditer(text):
        consumed.add(mm.start())
        exps.append((mm.group(1), ln(mm.start()), 'exports.X ='))
    for mm in RE_ESM_DEFAULT.finditer(text):
        if not at_stmt_start(text, mm.start()):
            continue
        consumed.add(mm.start())
        rest = text[mm.end():mm.end() + 200]
        fm = re.match(r'(?:async\s+)?function\b\s*\*?\s*(' + ID + r')?', rest)
        cm = re.match(r'class\b\s*(' + ID + r')?', rest)
        im = re.match(r'(' + ID + r')\s*(?:;|$|\n)', rest)
        if fm:
            name = 'default(' + (fm.group(1) or '匿名函数') + ')'
        elif cm and cm.group(1) and cm.group(1) != 'extends':
            name = 'default(' + cm.group(1) + ')'
        elif cm:
            name = 'default(匿名类)'
        elif im and im.group(1) not in ('new', 'await', 'async'):
            name = 'default(' + im.group(1) + ')'
        else:
            name = 'default'
        exps.append((name, ln(mm.start()), 'export default'))
    for mm in RE_ESM_FUNC.finditer(text):
        if not at_stmt_start(text, mm.start()):
            continue
        consumed.add(mm.start())
        exps.append((mm.group(1), ln(mm.start()), 'export function'))
    for mm in RE_ESM_CLASS.finditer(text):
        if not at_stmt_start(text, mm.start()):
            continue
        consumed.add(mm.start())
        exps.append((mm.group(1), ln(mm.start()), 'export class'))
    for mm in RE_ESM_TS.finditer(text):
        if not at_stmt_start(text, mm.start()):
            continue
        consumed.add(mm.start())
        exps.append((mm.group(1), ln(mm.start()), 'export type'))
    for mm in RE_ESM_VAR.finditer(text):
        if not at_stmt_start(text, mm.start()):
            continue
        consumed.add(mm.start())
        for name in var_declarators(m, mm.end()):
            exps.append((name, ln(mm.start()), 'export const'))
    for mm in RE_ESM_LIST.finditer(text):
        if not at_stmt_start(text, mm.start()):
            continue
        consumed.add(mm.start())
        for piece in mm.group(1).split(','):
            piece = re.sub(r'^\s*type\s+', '', piece).strip()
            if not piece:
                continue
            parts = re.split(r'\s+as\s+', piece)
            local, exported = parts[0].strip(), parts[-1].strip()
            if exported == 'default':
                exported = 'default(' + local + ')'
            exps.append((exported, ln(mm.start()), 'export { }'))
    for mm in RE_EXPORT_FROM.finditer(text):
        if not at_stmt_start(text, mm.start()):
            continue
        consumed.add(mm.start())
        got = string_at(m, mm.end())
        spec = got[1] if got and got[1] is not None else '?'
        if mm.group(3) is not None:
            for piece in mm.group(3).split(','):
                piece = re.sub(r'^\s*type\s+', '', piece).strip()
                if piece:
                    exported = re.split(r'\s+as\s+', piece)[-1].strip()
                    exps.append((exported, ln(mm.start()), 'export { } from ' + spec))
        elif mm.group(2):
            exps.append((mm.group(2), ln(mm.start()), 'export * as from ' + spec))
        else:
            exps.append(('*(' + spec + ')', ln(mm.start()), 'export * from'))

    leftover = []
    for t in RE_TRACE_CJS.finditer(text):
        if t.start() in consumed:
            continue
        assign = RE_TRACE_ASSIGN if t.group(0).startswith('module') else RE_TRACE_ASSIGN_MEMBER
        if assign.match(text, t.end()) or RE_TRACE_OBJ.search(text[max(0, t.start() - 60):t.start()]):
            leftover.append(t.start())
    for t in RE_TRACE_ESM.finditer(text):
        if t.start() not in consumed and at_stmt_start(text, t.start()):
            leftover.append(t.start())
    leftover.sort()
    if leftover:
        fi.unknown_export = True
        if not exps:
            exps.append(('?', ln(leftover[0]), '认不出的导出写法'))
    return fi


# ───────────────────────── 解析路径 ─────────────────────────

class Resolver:
    def __init__(self, root, tracked):
        self.root = root
        self.tracked = tracked
        self._pkg_cache = {}

    def _file(self, p):
        return p if p in self.tracked else None

    def _as_file(self, p):
        if p in self.tracked:
            return p
        for ext in RESOLVE_EXTS:
            if p + ext in self.tracked:
                return p + ext
        base, ext = posixpath.splitext(p)
        for alt in TS_SWAP.get(ext, ()):
            if base + alt in self.tracked:
                return base + alt
        return None

    def _as_dir(self, p):
        pj = posixpath.join(p, 'package.json')
        if pj in self.tracked:
            main = self._pkg_main(pj)
            if main:
                t = self._as_file(posixpath.normpath(posixpath.join(p, main)))
                if t:
                    return t
        for ext in RESOLVE_EXTS:
            q = posixpath.join(p, 'index' + ext)
            if q in self.tracked:
                return q
        return None

    def _pkg_main(self, pj):
        if pj not in self._pkg_cache:
            main = None
            try:
                with open(os.path.join(self.root, pj), 'rb') as f:
                    data = json.loads(f.read().decode('utf-8', 'replace'))
                if isinstance(data, dict) and isinstance(data.get('main'), str):
                    main = data['main']
            except Exception:
                main = None
            self._pkg_cache[pj] = main
        return self._pkg_cache[pj]

    def resolve(self, importer, spec):
        """返回 (是否相对, 解析到的仓库路径或 None)。"""
        clean = re.split(r'[?#]', spec, maxsplit=1)[0] if not spec.startswith('#') else spec
        if not (clean in ('.', '..') or clean.startswith('./') or clean.startswith('../')
                or clean.startswith('/')):
            return False, None
        if clean.startswith('/'):
            return True, None
        p = posixpath.normpath(posixpath.join(posixpath.dirname(importer), clean))
        if p == '.' or p.startswith('../') or p == '..':
            if p == '.':
                return True, self._as_dir('')
            return True, None
        if clean.endswith('/'):
            return True, self._as_dir(p)
        return True, self._as_file(p) or self._as_dir(p)


def package_name(spec):
    if spec.startswith('node:'):
        return 'builtin', spec[5:].split('/')[0]
    parts = spec.split('/')
    if spec.startswith('@') and len(parts) >= 2:
        name = parts[0] + '/' + parts[1]
    else:
        name = parts[0]
    if name in NODE_BUILTINS:
        return 'builtin', name
    return 'pkg', name


# ───────────────────────── 仓库 ─────────────────────────

def git(root, *args):
    return subprocess.run(['git', '-C', root] + list(args), stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE)


def is_source(p):
    if not p.endswith(SRC_EXTS):
        return False
    segs = p.split('/')[:-1]
    return not any(s in SKIP_DIRS for s in segs)


class Repo:
    def __init__(self, given):
        if not os.path.isdir(given):
            die('「' + given + '」不是目录')
        r = git(given, 'rev-parse', '--show-toplevel')
        if r.returncode != 0:
            die('「' + given + '」不在 git 仓库里')
        self.root = r.stdout.decode('utf-8', 'surrogateescape').strip()
        sub = os.path.relpath(os.path.realpath(given), os.path.realpath(self.root))
        self.sub = '' if sub == '.' else sub.replace(os.sep, '/')
        r = git(self.root, 'ls-files', '-z')
        if r.returncode != 0:
            die('git ls-files 失败：' + r.stderr.decode('utf-8', 'replace').strip())
        allfiles = [p for p in r.stdout.decode('utf-8', 'surrogateescape').split('\0') if p]
        self.tracked = set(allfiles)
        self.sources = sorted(p for p in allfiles if is_source(p))
        self.files = {}
        self.missing = []
        for p in self.sources:
            full = os.path.join(self.root, p)
            try:
                with open(full, 'rb') as f:
                    raw = f.read()
            except OSError:
                self.missing.append(p)
                continue
            src = raw.decode('utf-8', 'surrogateescape')
            self.files[p] = scan_file(p, src)
        res = Resolver(self.root, self.tracked)
        self.rev = {}   # 目标路径 -> [(引用者, 行号, 方式, 原文)]
        for p, fi in self.files.items():
            for ref in fi.refs:
                rel, target = res.resolve(p, ref[0])
                ref[3] = target
                ref[4] = rel
                if target:
                    self.rev.setdefault(target, []).append((p, ref[1], ref[2], ref[0]))

    def importers(self, p):
        """引用它的文件（去重，不含自己）。"""
        return sorted({r[0] for r in self.rev.get(p, []) if r[0] != p})

    def in_scope(self, prefixes):
        if not prefixes:
            return sorted(self.files)
        out = []
        for p in sorted(self.files):
            for pre in prefixes:
                if match_prefix(p, pre):
                    out.append(p)
                    break
        return out


def norm_prefix(pre):
    pre = pre.strip()
    while pre.startswith('./'):
        pre = pre[2:]
    return pre


def match_prefix(p, pre):
    if pre == '':
        return True
    if pre.endswith('/'):
        return p.startswith(pre)
    return p == pre or p.startswith(pre + '/')


# ───────────────────────── 输出 ─────────────────────────

def width(s):
    w = 0
    for ch in s:
        w += 2 if unicodedata.east_asian_width(ch) in ('W', 'F') else 1
    return w


def pad(s, w):
    return s + ' ' * max(0, w - width(s))


def short_list(items, k):
    if len(items) <= k:
        return ' '.join(items)
    return ' '.join(items[:k]) + ' …(共' + str(len(items)) + '个)'


def export_names(fi):
    names = []
    for name, _, _ in fi.exports:
        if name not in names:
            names.append(name)
    if fi.unknown_export and '?' not in names:
        names.append('?')
    return names


def local_ref_labels(fi):
    out = []
    for spec, _, _, target, rel in fi.refs:
        if not rel:
            continue
        label = spec if target else '?' + spec
        if label not in out:
            out.append(label)
    return out


def one_line(repo, p, pathw):
    fi = repo.files[p]
    ex = export_names(fi)
    ex_s = '导出 ' + short_list(ex, 6) if ex else '无导出'
    n_in = len(repo.importers(p))
    in_s = '← 被 %d 个引用' % n_in if n_in else '← 无人引用'
    refs = local_ref_labels(fi)
    line = '%s  %5d行  %s  %s' % (pad(p, pathw), fi.lines, ex_s, in_s)
    if refs:
        line += '  → 引 ' + short_list(refs, 6)
    return line


def packages_summary(repo, paths):
    pk, bi = {}, {}
    for p in paths:
        seen = set()
        for spec, _, _, _, rel in repo.files[p].refs:
            if rel:
                continue
            kind, name = package_name(spec)
            if (kind, name) in seen:
                continue
            seen.add((kind, name))
            (bi if kind == 'builtin' else pk)[name] = (bi if kind == 'builtin' else pk).get(name, 0) + 1
    fmt = lambda d: '、'.join('%s(%d)' % (k, v) for k, v in sorted(d.items(), key=lambda x: (-x[1], x[0])))
    lines = []
    lines.append('用到的包（括号里是几个文件用到）：' + (fmt(pk) or '无'))
    lines.append('Node 内置：' + (fmt(bi) or '无'))
    return lines


def cmd_list(repo, prefixes):
    paths = repo.in_scope(prefixes)
    total = sum(repo.files[p].lines for p in paths)
    unresolved = sum(1 for p in paths for r in repo.files[p].refs if r[4] and not r[3])
    scope = '、'.join(prefixes) if prefixes else '整个仓库'
    print('# %s  范围：%s  %d 个文件  共 %d 行  解析不到的相对引用 %d 处'
          % (repo.root, scope, len(paths), total, unresolved))
    groups = {}
    for p in paths:
        groups.setdefault(posixpath.dirname(p), []).append(p)
    for d in sorted(groups):
        files = sorted(groups[d], key=lambda x: x.lower())
        lines = sum(repo.files[p].lines for p in files)
        print()
        print('## %s/  %d 个文件  %d 行' % (d or '.', len(files), lines))
        pathw = min(60, max(width(p) for p in files))
        for p in files:
            print(one_line(repo, p, pathw))
    print()
    for l in packages_summary(repo, paths):
        print(l)
    if repo.missing:
        print('（git 里有、磁盘上读不到的 %d 个：%s）' % (len(repo.missing), short_list(repo.missing, 5)))


def cmd_top(repo, n, prefixes):
    paths = repo.in_scope(prefixes)
    paths.sort(key=lambda p: (-repo.files[p].lines, p))
    top = paths[:n]
    scope = '、'.join(prefixes) if prefixes else '整个仓库'
    print('# 最大的 %d 个文件（按行数）  范围：%s  共 %d 个文件' % (len(top), scope, len(paths)))
    if not top:
        return
    pathw = min(60, max(width(p) for p in top))
    for i, p in enumerate(top, 1):
        print('%3d. %s' % (i, one_line(repo, p, pathw)))


LITERAL_RE = re.compile(r"'([^'\\\n]*)'|\"([^\"\\\n]*)\"|`([^`\\\n]*)`")


def line_spells_path(line, tseg):
    base = tseg[-1]
    segs = []
    for m in LITERAL_RE.finditer(line):
        lit = next(g for g in m.groups() if g is not None)
        parts = [x for x in lit.split('/') if x not in ('', '.', '..')]
        segs.extend(parts)
        if not parts or parts[-1] != base:
            continue
        if len(tseg) == 1:
            if lit in (base, './' + base):
                return True
            continue
        k = 0
        while k < len(segs) and k < len(tseg) and segs[-1 - k] == tseg[-1 - k]:
            k += 1
        if k >= 2:
            return True
    return False


def literal_guesses(repo, t):
    """拼路径读 t 的那几行（不含已算成引用边的）：[(文件, 行号, 那一行)]。"""
    tseg = t.split('/')
    edges = {(r[0], r[1]) for r in repo.rev.get(t, [])}
    out = []
    for p in repo.sources:
        if p == t:
            continue
        try:
            with open(os.path.join(repo.root, p), 'rb') as f:
                text = f.read().decode('utf-8', 'surrogateescape')
        except OSError:
            continue
        if tseg[-1] not in text:
            continue
        for i, line in enumerate(text.split('\n'), 1):
            if tseg[-1] in line and (p, i) not in edges and line_spells_path(line, tseg):
                out.append((p, i, line.strip()))
    return out


def cmd_who(repo, target):
    t = target
    if os.path.isabs(t):
        rel = os.path.relpath(os.path.realpath(t), os.path.realpath(repo.root))
        t = rel.replace(os.sep, '/')
    t = norm_prefix(t)
    if t not in repo.tracked:
        base = posixpath.basename(t)
        cands = [p for p in sorted(repo.tracked) if posixpath.basename(p) == base]
        msg = '「' + target + '」不在仓库跟踪的文件里'
        if cands:
            msg += '；同名的有：' + '、'.join(cands[:8])
        die(msg)
    fi = repo.files.get(t)
    if fi is None:
        print('%s  （不是扫描范围里的源码文件，只列被谁引用）' % t)
    else:
        print('%s  %d行  %.1fKB' % (t, fi.lines, fi.size / 1024.0))
        print()
        names = export_names(fi)
        print('导出（%d）：%s' % (len([e for e in fi.exports if e[0] != '?']),
                                  '无' if not names else ''))
        for name, line, how in fi.exports:
            print('  第%d行  %s    〔%s〕' % (line, name, how))
        if fi.unknown_export and not any(e[0] == '?' for e in fi.exports):
            print('  ?  另外还有认不出的导出写法（module.exports / exports. / export 出现在别的地方）')
        print()
        local = [r for r in fi.refs if r[4]]
        print('引用了（相对路径 %d 个）：%s' % (len(local), '无' if not local else ''))
        for spec, line, how, target_p, _ in local:
            print('  第%d行  %-11s %s  →  %s' % (line, how, spec, target_p or '? 解析不到'))
        ext = [r for r in fi.refs if not r[4]]
        pk = sorted({package_name(r[0])[1] for r in ext if package_name(r[0])[0] == 'pkg'})
        bi = sorted({package_name(r[0])[1] for r in ext if package_name(r[0])[0] == 'builtin'})
        print('用到的包：' + ('、'.join(pk) or '无'))
        print('Node 内置：' + ('、'.join(bi) or '无'))
        if fi.dynamic:
            print('动态引用（参数是拼出来的，没算进上面）：%d 处，第 %s 行'
                  % (len(fi.dynamic), '、'.join(str(l) for l, _ in fi.dynamic[:12])))
        print()
    rev = sorted(repo.rev.get(t, []), key=lambda r: (r[0], r[1]))
    importers = repo.importers(t)
    print('被引用（%d 个文件，%d 处）：%s' % (len(importers), len([r for r in rev if r[0] != t]),
                                        '无' if not importers else ''))
    for who, line, how, spec in rev:
        if who == t:
            continue
        print('  %s:%d  %s %s' % (who, line, how, spec))
    guesses = literal_guesses(repo, t)
    print()
    print('按字面量猜的（拼路径读它的，不是引用边；自己核）：%s' % ('%d 处' % len(guesses) if guesses else '无'))
    for who, line, txt in guesses[:40]:
        print('  %s:%d  %s' % (who, line, txt if len(txt) <= 140 else txt[:140] + '…'))
    if len(guesses) > 40:
        print('  …还有 %d 处没列' % (len(guesses) - 40))


def tarjan(nodes, edges):
    index = {}
    low = {}
    on = set()
    stack = []
    sccs = []
    counter = [0]
    for root in nodes:
        if root in index:
            continue
        # 迭代版，避免递归太深
        work = [(root, iter(edges.get(root, ())))]
        index[root] = low[root] = counter[0]
        counter[0] += 1
        stack.append(root)
        on.add(root)
        while work:
            v, it = work[-1]
            pushed = False
            for w in it:
                if w not in index:
                    index[w] = low[w] = counter[0]
                    counter[0] += 1
                    stack.append(w)
                    on.add(w)
                    work.append((w, iter(edges.get(w, ()))))
                    pushed = True
                    break
                elif w in on:
                    low[v] = min(low[v], index[w])
            if pushed:
                continue
            work.pop()
            if work:
                u = work[-1][0]
                low[u] = min(low[u], low[v])
            if low[v] == index[v]:
                comp = []
                while True:
                    w = stack.pop()
                    on.discard(w)
                    comp.append(w)
                    if w == v:
                        break
                sccs.append(comp)
    return sccs


def cycle_path(start, comp_set, edges):
    """在强连通分量里找一条从 start 出发回到 start 的最短环。"""
    from collections import deque
    prev = {}
    q = deque()
    for w in sorted(edges.get(start, ())):
        if w == start:
            return [start, start]
        if w in comp_set and w not in prev:
            prev[w] = start
            q.append(w)
    while q:
        v = q.popleft()
        for w in sorted(edges.get(v, ())):
            if w == start:
                path = [v]
                while path[-1] != start:
                    path.append(prev[path[-1]])
                path.reverse()
                return path + [start]
            if w in comp_set and w not in prev:
                prev[w] = v
                q.append(w)
    return None


def cmd_cycles(repo, prefixes):
    nodes = sorted(repo.files)
    edges = {}
    hop = {}   # (a, b) -> 第一处引用 (行号, 方式, 原文)
    for p in nodes:
        for spec, line, how, target, _ in repo.files[p].refs:
            if target and target in repo.files:
                edges.setdefault(p, set()).add(target)
                hop.setdefault((p, target), (line, how, spec))
    sccs = []
    for comp in tarjan(nodes, edges):
        if len(comp) > 1 or (comp[0] in edges.get(comp[0], ())):
            sccs.append(sorted(comp))
    if prefixes:
        sccs = [c for c in sccs if any(match_prefix(p, pre) for p in c for pre in prefixes)]
    sccs.sort(key=lambda c: (-len(c), c[0]))
    scope = '、'.join(prefixes) if prefixes else '整个仓库'
    print('# 成环的文件组  范围：%s  共 %d 组（边 = 静态的 require / import / import() / export from）'
          % (scope, len(sccs)))
    for i, comp in enumerate(sccs, 1):
        cs = set(comp)
        kind = '自己引自己' if len(comp) == 1 else ('互相引用' if len(comp) == 2 else '成环')
        print()
        print('环 %d（%d 个文件，%s）' % (i, len(comp), kind))
        for p in comp:
            print('  ' + p)
        path = cycle_path(comp[0], cs, edges)
        if path:
            print('  环路：' + ' → '.join(path))
            for a, b in zip(path, path[1:]):
                line, how, spec = hop[(a, b)]
                print('    %s:%d  %s %s' % (a, line, how, spec))


def main(argv):
    if not argv:
        sys.stderr.write(HELP)
        return 2
    if any(a in ('-h', '--help') for a in argv):
        sys.stdout.write(HELP)
        return 0
    who = None
    top = None
    cycles = False
    pos = []
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == '--who':
            if i + 1 >= len(argv):
                die('--who 后面要跟一个文件')
            if who is not None:
                die('--who 只能给一次')
            who = argv[i + 1]
            i += 2
            continue
        if a == '--top':
            if i + 1 >= len(argv):
                die('--top 后面要跟一个正整数')
            try:
                top = int(argv[i + 1])
            except ValueError:
                die('--top 后面要跟一个正整数，收到「' + argv[i + 1] + '」')
            if top <= 0:
                die('--top 后面要跟一个正整数，收到「' + argv[i + 1] + '」')
            i += 2
            continue
        if a == '--cycles':
            cycles = True
            i += 1
            continue
        if a.startswith('-') and a != '-':
            die('不认识的参数「' + a + '」')
        pos.append(a)
        i += 1
    modes = sum([who is not None, top is not None, cycles])
    if modes > 1:
        die('--who / --top / --cycles 一次只能用一个')
    if not pos:
        die('缺 <仓库目录>')
    if who is not None and len(pos) > 1:
        die('--who 不接路径前缀（反向边总是在整个仓库里找）')
    t0 = time.time()
    repo = Repo(pos[0])
    prefixes = [norm_prefix(p) for p in pos[1:]]
    if not prefixes and repo.sub and who is None:
        prefixes = [repo.sub]
        sys.stderr.write('codemap：按仓库根 %s 扫，%s 当作路径前缀\n' % (repo.root, repo.sub))
    if prefixes:
        hit = [pre for pre in prefixes if any(match_prefix(p, pre) for p in repo.files)]
        if not hit:
            die('路径前缀「' + '、'.join(prefixes) + '」一个源码文件都没匹配到')
        for pre in prefixes:
            if pre not in hit:
                sys.stderr.write('codemap：前缀「%s」没匹配到文件，忽略\n' % pre)
        prefixes = hit
    if who is not None:
        cmd_who(repo, who)
    elif top is not None:
        cmd_top(repo, top, prefixes)
    elif cycles:
        cmd_cycles(repo, prefixes)
    else:
        cmd_list(repo, prefixes)
    sys.stderr.write('codemap：扫了 %d 个源码文件（只认 JS / TS：.js .mjs .cjs .ts .tsx .jsx），用时 %.2f 秒\n'
                     % (len(repo.files), time.time() - t0))
    return 0


if __name__ == '__main__':
    sys.exit(run_masked(lambda: main(sys.argv[1:])))
