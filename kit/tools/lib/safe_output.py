"""safe_output —— 工具进程的输出只有一个口。

run_masked 把整个进程的 stdout、stderr 收进缓冲，退出时统一遮一遍再写出去：
argparse、ToolError、git 报错、非数字退出值、没料到的异常、Ctrl-C
都走这一个口。没料到的异常只报类型，不带 traceback（工具自己的 main
里还接着 ToolError 出更具体的人话，这里兜的是它没接住的那种）。

出口遮和扫描认是两份表达式，⛔ 共用一个：扫描要准（KEY_PATTERNS
带词边界，scrub-scan 拿它认命中）；出口要严（MASK_PATTERNS 去掉左边界，
前面贴着 _、字母、汉字、git 转义出的 \t 这类也遮，宁可多遮）。
"""
import contextlib
import io
import re
import sys

from lib.contractlib import ToolError

MASKED = '<隐去>'

# 扫描认命中用的（带左词边界）：scrub-scan 拿这个判断「这行/这个文件名有没有钥匙」。
# 表达式拼出来写，⛔ 字面量：这份文件自己也在被扫的那一版里。
KEY_PATTERNS = [
    ('sk- 形状的钥匙', re.compile(r'\bsk' + r'-[A-Za-z0-9_-]{20,}')),
    ('ghp_ 形状的钥匙', re.compile(r'\b' + 'ghp_' + r'[A-Za-z0-9]{30,}')),
    ('github_pat_ 形状的钥匙', re.compile(r'\b' + 'github_pat_' + r'[A-Za-z0-9_]{20,}')),
    ('xox 形状的钥匙', re.compile(r'\b' + 'xox' + r'[baprs]-[A-Za-z0-9-]{10,}')),
    ('AKIA 形状的钥匙', re.compile(r'\b' + 'AKIA' + r'[0-9A-Z]{16}')),
    ('私钥头', re.compile(r'BEGI' + r'N [A-Z ]*PRIVATE KEY')),
]

# 出口遮用的：同一组形状去掉左边界。前面贴控制字符（git 转义成 \t 后是
# 字母 t）、_、字母、汉字都照遮；多遮一点没关系，漏遮就是漏钥匙。
MASK_PATTERNS = [pattern for _, pattern in (
    ('sk- 形状的钥匙', re.compile(r'sk' + r'-[A-Za-z0-9_-]{20,}')),
    ('ghp_ 形状的钥匙', re.compile(r'ghp_' + r'[A-Za-z0-9]{30,}')),
    ('github_pat_ 形状的钥匙', re.compile(r'github_pat_' + r'[A-Za-z0-9_]{20,}')),
    ('xox 形状的钥匙', re.compile(r'xox' + r'[baprs]-[A-Za-z0-9-]{10,}')),
    ('AKIA 形状的钥匙', re.compile(r'AKIA' + r'[0-9A-Z]{16}')),
    ('私钥头', re.compile(r'BEGI' + r'N [A-Z ]*PRIVATE KEY')),
)]


def use_utf8_streams():
    """把真流统一成 UTF-8、只写 LF（W7）：Windows 上接管道时默认是系统代码页（中文当场
    UnicodeEncodeError），文本模式还把 \\n 写成 \\r\\n。

    在**导入时**调，⛔ 不能等到 run_masked 的 finally：真流还有实时写口（test-run 的 live
    和 MaskedTee 直接写 sys.__stdout__），那些写在 finally 之前就出去了。编不出来的字节
    换成转义，比整份输出崩掉好；遮钥匙是在字符串上做的，跟这里换不换 errors 无关。
    被别的东西换掉、没有 reconfigure 的流跳过、不崩。"""
    seen = set()
    for stream in (sys.stdout, sys.stderr, sys.__stdout__, sys.__stderr__):
        if stream is None or id(stream) in seen:
            continue
        seen.add(id(stream))
        reconfigure = getattr(stream, 'reconfigure', None)
        if reconfigure is not None:
            reconfigure(encoding='utf-8', errors='backslashreplace', newline='\n')


use_utf8_streams()


def mask_keys(text):
    """出口遮（比扫描宽）：钥匙形状不管出现在什么字段里、前面贴什么都换成 <隐去>。
    ⛔ 别在截断之后遮：截字的地方先过它再截。"""
    out = text or ''
    for pattern in MASK_PATTERNS:
        out = pattern.sub(MASKED, out)
    return out


def run_masked(main):
    """包住工具的 main：先跑（输出全进缓冲），退之前把缓冲遮一遍再写真流，回退出码。
    SystemExit 按 CPython 的样子转；KeyboardInterrupt 缓冲照样遮完写出、一行「中断了」退 130。"""
    stdout, stderr = io.StringIO(), io.StringIO()
    code = 0
    try:
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            try:
                result = main()
            except SystemExit as error:
                result = error.code
            except KeyboardInterrupt:
                print('⛔ 中断了', file=sys.stderr)
                result = 130
            except ToolError as error:
                print('⛔ %s' % error, file=sys.stderr)
                result = 2
            except Exception as error:
                print('⛔ 撞上了没料到的错（%s）：报给写这个工具的人' % type(error).__name__, file=sys.stderr)
                result = 2
            if result is None:
                code = 0
            elif isinstance(result, int):
                code = result
            else:
                # CPython 的样子：code 不是数就把对象本身打去 stderr、退 1——也进缓冲，⛔ 写在口外
                print(result, file=sys.stderr)
                code = 1
    finally:
        sys.stdout.write(mask_keys(stdout.getvalue()))
        sys.stderr.write(mask_keys(stderr.getvalue()))
    return code
