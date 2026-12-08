"""contract-check —— 合同核对器：拿真代码对合同，只列事实，判断还是写合同的人。

用法：
  mousecrew-tool contract-check <合同.md> <仓库目录> [<提交>]     提交不给就照 base 顺序认

打四样：
  一、合同里每个「文件:行号」（`x.js:12`、`src/a.js:30-41`，只写了文件名也认，仓里唯一就行）：
     那几行原文，连同往上找到的函数头。「照旧 / 在 X 里」对不对，读这一段。
  二、合同里反引号括着的名字（函数、字段、接口路径），在整个仓里 grep：有哪些文件提到它，
     不在【块】圈到的地方里的标出来——要么写进「另动」，要么在合同里写一句为什么不用改。
  三、规矩文件（skill mousecrew-workflow 的 合同-碰到这些.md）「碰到这些要点名写」那一节里，这张合同命中的规矩（工具披露：只打命中的）：
     每条规矩末尾一行〔见：a｜b〕（合同正文里出现其中任何一个字就算命中；【共同验收】【不做】两栏不算）、〔仓：xxx｜…〕（仓库目录或合同文件名带它
     才算；两样都有要两样都对）、〔要有：x＋y〕（命中了，合同里就得每个都写着，缺了打 ⛔）。字不分大小写。
     某条规矩一个〔见〕〔仓〕都没有、或者那一节找不到 ⇒ 当场报规矩读坏、退 2（⛔ 读不到就当没有）。

  四、【块】认到仓里：一行块名照项目的分块说明认（没有分块说明的按路径前两层），认不出打 ⛔ 并列出这个仓有哪些块；
     没有【块】这一节打 ⛔（【准改的文件】不再认，写了只当正文）。「另动」每份打它在哪一块；写了、仓里没有的打出来（新建的就对）。

  --rules  只打第三样（不读仓库，仓库目录只用来认〔仓〕）     --brief  第三样只打标题、不打全文
  退出码：有 ⛔（〔要有〕的字没写、没有【块】、块名认不出或认不准）退 1；规矩读坏退 2；别的 0。一、二只列事实，不影响退出码。
管不到的：那一行的意思是不是我说的那样；名字太常见（一个词到处都有）的会很吵，按需看。
  〔见〕是字面匹配：命中了不等于这条真管这张单，没命中也不等于不管（「没命中」那一行扫一眼）。
"""
import os
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from lib.blocklib import BlockMap  # noqa: E402
from lib.contractlib import (ToolError, allowed_files, block_extra_tokens, footprint,  # noqa: E402
                             resolve_base, token_paths)  # 【块】怎么认，只在 contractlib / blocklib 一处
from lib.safe_output import run_masked  # noqa: E402


def repo_where(repo, contract):
    """〔仓：…〕拿来比的字：仓的真实路径 + 它 origin 的地址 + 合同文件名。
    只看路径的话，系统临时目录下的树里没有仓名，〔仓〕那几条会悄悄不查。"""
    run = subprocess.run(['git', '-C', repo, 'remote', 'get-url', 'origin'], capture_output=True, text=True)
    return f'{os.path.realpath(repo)} {run.stdout.strip()} {os.path.basename(contract)}'


# 读 App 随版本更新的规矩文件，不读用户工作区里的副本。
TEMPLATE = os.environ.get('CONTRACT_TEMPLATE') or os.path.join(
    os.path.dirname(os.path.realpath(__file__)), '..', 'seat', 'skills', 'mousecrew-workflow', '合同-碰到这些.md')
RULES_HEAD = '## 碰到这些要点名写'
TAG = re.compile(r'〔(见|仓|要有)：([^〕]*)〕')

CODE_EXT = (r'(?:js|jsx|ts|tsx|mjs|cjs|css|scss|json|py|sh|md|go|rs|java|kt|kts|rb|php|c|h|cpp|hpp|cc|hh|cs|m|mm'
            r'|swift|vue|svelte|html|htm|xml|yaml|yml|toml|ini|sql|lua|pl|ex|exs|erl|hrl|dart|scala|clj|proto|tf|zig)')
LINE_REF = re.compile(r'(?<![\w/.-])((?:[\w.-]+/)*[\w.-]+\.' + CODE_EXT + r'):(\d+)(?:\s*[-–~]\s*(\d+))?')
TICK = re.compile(r'`([^`\n]+)`')
IDENT = re.compile(r'^(?:[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\(\))?|/api/[\w/:{}-]+)$')
FUNC_HEAD = re.compile(
    r'^\s*(?:export\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)'
    r'|^\s*(?:export\s+)?class\s+([\w$]+)'
    r'|^\s*(?:static\s+)?(?:async\s+)?([\w$]+)\s*\([^)]*\)\s*\{\s*$'
    r'|^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>)'
    r'|^\s*([\w$]+)\s*:\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>)'
    r'|^\s*(?:test|it|describe)\(\s*([\'"`].{0,60})'
)
SKIP_WORDS = {'if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'do', 'try', 'function'}


def git_quiet(repo, *args):
    run = subprocess.run(['git', '-C', repo, '-c', 'core.quotepath=false', *args], capture_output=True, text=True)
    return run.stdout if run.returncode == 0 else None


def strip_boilerplate(text):
    # 每张都抄的套话（共同验收）和头上 > 开头的说明行：那里的名字和字是规矩本身，不是这张单要动的东西
    text = re.sub(r'^【共同验收】.*?(?=\n【)', '', text, flags=re.S | re.M)
    return '\n'.join(line for line in text.split('\n') if not line.startswith('>'))


def load_rules(path):
    try:
        lines = open(path, encoding='utf8').read().split('\n')
    except OSError as error:
        raise ToolError('规矩读坏（%s）：读不到：%s' % (path, error))
    if RULES_HEAD not in lines:
        raise ToolError('规矩读坏（%s）：找不到「%s」那一节' % (path, RULES_HEAD))
    start = lines.index(RULES_HEAD)
    end = next((i for i in range(start + 1, len(lines)) if lines[i].startswith('## ')), len(lines))
    rules = []
    for i in range(start + 1, end):
        if not lines[i].startswith('- **'):
            continue
        j = i
        while j + 1 < end and lines[j + 1].startswith('  '):
            j += 1
        block = lines[i:j + 1]
        title = re.match(r'- \*\*(.+?)\*\*', block[0])
        title = title.group(1) if title else block[0][2:40]
        tags = {'见': [], '仓': [], '要有': []}
        for kind, value in TAG.findall('\n'.join(block)):
            words = [word.strip() for word in re.split('[｜＋]', value)]
            if not all(words):
                raise ToolError('规矩读坏（%s）：第 %d 行「%s」的〔%s〕里有空的一格' % (path, i + 1, title[:30], kind))
            tags[kind] += words
        if not tags['见'] and not tags['仓']:
            raise ToolError('规矩读坏（%s）：第 %d 行「%s」没有〔见〕也没有〔仓〕（新加的规矩要配一行，见本工具头上）'
                            % (path, i + 1, title[:30]))
        body = [line for line in block if not TAG.sub('', line).strip() == '']
        rules.append({'title': title, 'line': i + 1, 'body': body, **tags})
    if not rules:
        raise ToolError('规矩读坏（%s）：那一节一条「- **」开头的规矩都没读到' % path)
    return rules


def check_rules(text, where, brief):
    rules = load_rules(TEMPLATE)
    # 〔见〕不看套话（共同验收里的「真钥匙」「两份构建」会把每张单都点亮）和【不做】（列的是这张不管的）；〔要有〕看全文
    low = re.sub(r'^【(?:共同验收|不做)】.*?(?=\n【|\Z)', '', text, flags=re.S | re.M).lower()   # 只认行首的节头，正文里提一句不算
    full, where_low = text.lower(), where.lower()
    hits, missed = [], []
    for rule in rules:
        if rule['仓'] and not any(word.lower() in where_low for word in rule['仓']):
            missed.append(rule['title'])
            continue
        why = [word for word in rule['见'] if word.lower() in low]
        if rule['见'] and not why:
            missed.append(rule['title'])
            continue
        lacking = [word for word in rule['要有'] if word.lower() not in full]
        hits.append((rule, why, lacking))
    bad = sum(1 for _, _, lacking in hits if lacking)
    print(f'\n三、模板「碰到这些要点名写」：{len(rules)} 条里命中 {len(hits)} 条' + (f'，⛔ {bad} 条要写的字没写' if bad else ''))
    for rule, why, lacking in sorted(hits, key=lambda hit: not hit[2]):
        reason = '见：' + '、'.join(why[:3]) if why else '仓'
        tail = f' —— 合同里没有：{"、".join(lacking)}' if lacking else ''
        print(f'  {"⛔" if lacking else "·"} {rule["title"][:60]}（{reason}；模板第 {rule["line"]} 行）{tail}')
        if not brief:
            for line in rule['body']:
                print('      ' + line.strip())
    if missed:
        print(f'  没命中 {len(missed)} 条：' + '、'.join(title[:24] for title in missed))
    return bad


def check_blocks(text, files, blockmap):
    """四、【块】认到仓里：一行块名照分块说明认（没有的按目录），认不出、认不准、没有这一节都 ⛔；另动每份打它在哪一块。"""
    bad = []
    print('\n四、【块】认到仓里')
    if not re.search(r'^【块】', text, re.M):
        bad.append('没有【块】这一节（【准改的文件】不再认，写了只当正文）：写这张落在哪一块，'
                   '块名照分块说明的块名抄，出了这一块只动一两处的写「另动」')
    else:
        named, extra, unsure = footprint(text, files, blockmap)
        for name, choices in sorted(unsure.items()):
            bad.append(f'【块】里的「{name}」认不准：{" / ".join(choices)}，写全名')
        if not named and not unsure:
            shown = '、'.join(f'{block}（{size} 份）' for block, size in blockmap.by_size())
            bad.append(f'【块】里的块名认不出，这个仓的块（文件数从多到少）：{shown or "（一块都没有）"}')
        for block in named:
            print(f'  ✓ 块：{blockmap.label(block)}（{len(blockmap.blocks.get(block, ()))} 份）')
            if blockmap.subs(block):
                print(f'  ⚠️ {block} 分了小块（{"、".join(name.rsplit("/", 1)[1] for name in blockmap.subs(block))}），'
                      '写大块＝圈住全部小块；只落在其中一两块就写小块')
        tokens = {token: token_paths(token, files) for token in block_extra_tokens(text)}
        for token, paths in sorted(tokens.items()):
            if '*' not in token and len(paths) > 1:
                bad.append(f'另动的 `{token}` 认到仓里 {len(paths)} 份：写全路径')
        for path in sorted(extra):
            block = blockmap.of(path)
            where = blockmap.label(block) if block else blockmap.why_none(path)
            print(f'  ✓ 另动：{path}（在 {where}）')
        absent = sorted(token for token, paths in tokens.items() if re.search(r'\.' + CODE_EXT + '$', token) and not paths)
        if absent:
            print(f'  · 另动里写了、仓里没有的（新建的就对；不是新建 ⇒ 路径写错了）：{"、".join(absent)}')
    for line in bad:
        print(f'  ⛔ {line}')
    return len(bad)


def check(text, contract, repo, commit, brief):
    files = (git_quiet(repo, 'ls-tree', '-r', '--name-only', commit) or '').splitlines()
    if not files:
        sys.exit(f'{repo} 里读不到提交 {commit}')
    sha = (git_quiet(repo, 'rev-parse', '--short', commit) or commit).strip()
    print(f'对着 {repo} @ {sha}\n')

    def resolve(name):
        hits = sorted(token_paths(name, files))
        if len(hits) > 1 and '*' not in name:
            # 同名好几份：合同里别处写过全路径（或更长的一截）的那份算
            named = [path for path in hits if any(path.endswith(token) and len(token) > len(name)
                                                  for token in re.findall(r'[\w./-]+/' + re.escape(name), text))]
            if len(named) == 1:
                return named
        return hits

    # 一、文件:行号
    print('一、文件:行号')
    seen = set()
    for match in LINE_REF.finditer(text):
        name, start, end = match.group(1), int(match.group(2)), match.group(3)
        end = int(end) if end else start
        hits = resolve(name)
        key = (hits[0] if len(hits) == 1 else name, start, end)
        if key in seen:
            continue
        seen.add(key)
        if len(hits) != 1:
            print(f'  ⚠️ {name}:{start} —— 仓里{"没有这个文件" if not hits else "有 " + str(len(hits)) + " 份同名：" + "、".join(hits[:4])}')
            continue
        body = (git_quiet(repo, 'show', f'{commit}:{hits[0]}') or '').split('\n')
        if start > len(body):
            print(f'  ⚠️ {hits[0]}:{start} —— 文件只有 {len(body)} 行')
            continue
        head = None
        for index in range(start - 1, -1, -1):
            found = FUNC_HEAD.match(body[index])
            if not found or next(group for group in found.groups() if group) in SKIP_WORDS:
                continue
            # 函数头到目标行之间括号要还没配平（不然那个函数在目标行之前就收了）；字符串里的括号不管
            depth, closed = 0, False
            for line in body[index:start - 1]:
                depth += line.count('{') - line.count('}')
                if depth <= 0 and '{' in ''.join(body[index:start - 1]):
                    closed = True
                    break
            if index == start - 1 or not closed:
                head = (index + 1, body[index].strip())
                break
        where = f'在 :{head[0]} {head[1][:90]}' if head else '往上没找到函数头（顶层）'
        print(f'  {hits[0]}:{start}{"-" + str(end) if end != start else ""}  {where}')
        for number in range(start, min(end, start + 7) + 1):
            print(f'      {number:>5}  {body[number - 1].rstrip()[:150]}')
        if end > start + 7:
            print(f'      …（还有 {end - start - 7} 行）')

    # 二、名字 → 谁提到它，不在【块】圈到的地方里的（搜整个仓，不挑目录——别的项目不叫 src）
    show = lambda path: git_quiet(repo, 'show', f'{commit}:{path}')  # noqa: E731
    blockmap = BlockMap(files, show)
    allowed = allowed_files(text, files, blockmap)
    named, extra, _ = footprint(text, files, blockmap)
    print(f'\n二、名字 → 提到它的文件（块 {"、".join(named) or "没认出来"}，圈里 {len(allowed)} 份）')
    names = []
    body_text = strip_boilerplate(text)
    for token in TICK.findall(body_text):
        token = token.strip().removesuffix('()')
        if (IDENT.match(token) and len(token) >= 5 and token not in names
                and not re.search(r'\.' + CODE_EXT + '$', token) and not re.fullmatch(r'[0-9a-f]{7,40}', token)):
            names.append(token)
    for name in names:
        leaf = name.split('.')[-1] if not name.startswith('/api/') else name
        if name.startswith('/api/'):
            out = git_quiet(repo, 'grep', '-l', '-F', '-e', name, commit)
        else:
            out = git_quiet(repo, 'grep', '-l', '-F', '-w', '-e', leaf, commit)
        hits = sorted({line.split(':', 1)[1] for line in (out or '').splitlines() if ':' in line})
        if not hits:
            print(f'  ⚠️ `{name}`：仓里一处都没有（名字写错了，或者是要新加的）')
            continue
        outside = [path for path in hits if path not in allowed]
        # 测试另算：测试和分块说明是块里的联动，不算块外
        tests = [path for path in outside if re.search(r'(^|/)tests?/|\.test\.|-samples?\.|-mutations\.', path)]
        sources = [path for path in outside if path not in tests]
        more = f'（另有块外的测试 {len(tests)} 份）' if tests else ''
        if not sources:
            print(f'  ✓ `{name}`：{len(hits)} 份，源文件都在块里{more}')
        elif len(sources) > 12:
            print(f'  · `{name}`：{len(hits)} 份，⚠️ 块外源文件 {len(sources)} 份（太常见，按需自己 grep）{more}')
        else:
            print(f'  ⚠️ `{name}`：块外源文件 {len(sources)} 份：{"、".join(sources)}{more}')

    bad = check_rules(text, repo_where(repo, contract), brief)
    bad += check_blocks(text, files, blockmap)
    return 1 if bad else 0


def main():
    flags = {arg for arg in sys.argv[1:] if arg.startswith('--')}
    args = [arg for arg in sys.argv[1:] if not arg.startswith('--')]
    if len(args) < 2 or flags - {'--rules', '--brief'}:
        sys.exit(__doc__)
    contract, repo = args[0], args[1]
    text = open(contract, encoding='utf8').read()
    if '--rules' in flags:
        return 1 if check_rules(text, repo_where(repo, contract), '--brief' in flags) else 0
    commit = args[2] if len(args) > 2 else resolve_base(repo, None)
    if commit is None:
        sys.exit(f'{repo} 里认不出要对哪个提交（新仓根提交？给第三个参数）')
    return check(text, contract, repo, commit, '--brief' in flags)


if __name__ == '__main__':
    sys.exit(run_masked(main))
