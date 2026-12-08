"""项目的分块：照仓里的分块说明（ARCHITECTURE.md）认每份文件归哪一块。contract-check 读它，别处要认块也从这里拿。

分块说明两种写法，都照项目里原样读，⛔ 在这里另抄一份块表：
- 归属表：「## 文件归属表」下面「### 块名」再「- 路径」；路径相对说明所在的目录或仓根。
  一块分了小块的，「### 块名」下面再「#### 小块名」，文件挂在小块下面：小块各算一块，名字＝块名/小块名；
  点了大块的（老合同、没写到小块的）圈住它全部小块，和其中任一小块都算同块。
- 目录表：「## Partitions」下面每条开头的 `目录/`，文件归最长的那个目录；
  开头是 `文件名`（不带 /）的那条登记说明所在目录根上的文件，这条里点了名的根上文件归一块，名字就是那个目录。
没有分块说明管到的产品文件，按路径前两层算一块（desktop/main），根上的文件自己一块。
测试（连夹具、旧账、例外表）和分块说明本身不归块：改它们是块里的联动。
产品里各块各改自己那一行的登记表（运行时也读，不能放进测试目录）登在分块说明「## 联动文件」下面「- 路径」（同归属表的路径写法），也算联动。
块的名字＝说明所在目录/块名（src/小机的窗口、desktop/renderer/右栏和看板、kit/core/hooks）；小块再接 /小块名。

仓里的路径 git 一律给 `/`：拼仓里路径只用 posixpath，⛔ os.path（Windows 上拼出反斜杠，块一个都对不上）。
"""
import posixpath
import re

TEST_PATH = re.compile(r'(^|/)tests?/|\.test\.|-samples?\.|-mutations\.')
DOC = 'ARCHITECTURE.md'
TABLE_HEAD = re.compile(r'^## 文件归属表\s*$', re.M)
DIR_HEAD = re.compile(r'^## Partitions\s*$', re.M)
LINKED_HEAD = re.compile(r'^## 联动文件\s*$', re.M)
LIST_ITEM = re.compile(r'^-\s+`?([^`\s]+)`?\s*$')
COUNT_TAIL = re.compile(r'\s*[（(]\d+[)）]\s*$')


def linked(path):
    """改它算块里的联动、不归哪一块：测试（连夹具、旧账、例外表）和分块说明本身。"""
    return bool(TEST_PATH.search(path)) or posixpath.basename(path) == DOC


def by_folder(path):
    parts = path.split('/')
    return path if len(parts) == 1 else '/'.join(parts[:2]) if len(parts) > 2 else parts[0]


def section_lines(text, head):
    found = head.search(text)
    if not found:
        return None
    rest = text[found.end():]
    end = re.search(r'^## ', rest, re.M)
    return (rest[:end.start()] if end else rest).splitlines()


class BlockMap:
    """一个提交上的分块：owner 文件 → 块，blocks 块 → 文件，docs 块 → 分块说明，guessed 是按目录凑的块。"""

    def __init__(self, files, show):
        self.files = set(files)
        self.owner, self.docs, self.prefixes, self.short = {}, {}, {}, {}
        self.guessed, self.tables, self.declared = set(), set(), set()
        self.parent = {}
        for doc in sorted(path for path in self.files if posixpath.basename(path) == DOC):
            self._read(doc, show(doc) or '')
        for path in sorted(self.files):
            if path not in self.owner and not self.is_linked(path):
                self.owner[path] = self._by_prefix(path) or self._guess(path)
        self.blocks = {}
        for path, block in self.owner.items():
            self.blocks.setdefault(block, set()).add(path)
            if block in self.parent:
                self.blocks.setdefault(self.parent[block], set()).add(path)

    def _find(self, folder, listed):
        for path in (posixpath.join(folder, listed), listed):
            if path in self.files:
                return path
        return None

    def _read(self, doc, text):
        folder = posixpath.dirname(doc)
        for line in section_lines(text, LINKED_HEAD) or []:
            item = LIST_ITEM.match(line)
            path = item and self._find(folder, item.group(1))
            if path:
                self.declared.add(path)
        table = section_lines(text, TABLE_HEAD)
        if table is not None:
            self.tables.add(doc)
            block = top = None
            for line in table:
                head = re.match(r'^(###|####)\s+(.+?)\s*$', line)
                if head and (head.group(1) == '###' or top):
                    name = COUNT_TAIL.sub('', head.group(2)).strip()
                    if head.group(1) == '###':
                        block = top = f'{folder}/{name}' if folder else name
                    else:
                        block = f'{top}/{name}'
                        self.parent[block] = top
                    self.docs[block] = doc
                    self.short.setdefault(name, set()).add(block)
                    continue
                item = LIST_ITEM.match(line)
                path = block and item and self._find(folder, item.group(1))
                if path:
                    self.owner[path] = block
            return
        for line in section_lines(text, DIR_HEAD) or []:
            item = re.match(r'^-\s+`([^`]+)/`', line)
            if item:
                block = posixpath.join(folder, item.group(1))
                self.prefixes[block] = doc
                self.docs[block] = doc
            elif re.match(r'^-\s+`[^`/]+`', line):
                for name in re.findall(r'`([^`/]+)`', line):
                    path = posixpath.join(folder, name)
                    if path in self.files:
                        self.owner[path] = folder or name
                        self.docs[folder or name] = doc

    def _by_prefix(self, path):
        hits = [block for block in self.prefixes if path.startswith(block + '/')]
        return max(hits, key=len) if hits else None

    def _guess(self, path):
        block = by_folder(path)
        self.guessed.add(block)
        return block

    def of(self, path):
        """文件归哪块。回 None 的两种（why_none 说是哪种）：联动；仓里还没有、归属表管着的目录里新建的（归哪块看合同，这个提交上认不出）。
        别的新建文件：目录表照目录认，没有分块说明的按目录。"""
        if self.is_linked(path):
            return None
        if path in self.owner:
            return self.owner[path]
        return self._by_prefix(path) or (None if self.pending_doc(path) else by_folder(path))

    def pending_doc(self, path):
        """仓里还没有、所在目录（往上找）归一份归属表管的新文件：回那份分块说明；不是这种回 None。"""
        if path in self.files:
            return None
        folder = posixpath.dirname(path)
        while folder:
            if posixpath.join(folder, DOC) in self.tables:
                return posixpath.join(folder, DOC)
            folder = posixpath.dirname(folder)
        return None

    def is_linked(self, path):
        return linked(path) or path in self.declared

    def why_none(self, path):
        doc = self.pending_doc(path)
        return f'新文件，归哪块看合同（要登记进 {doc}）' if doc else '联动（测试、分块说明、旧账、登了「联动文件」的表），不算块'

    def cover(self, block, blocks):
        """blocks 里圈住 block 的那一块（它自己，或它的大块）；没有回 None。"""
        if block in blocks:
            return block
        return self.parent.get(block) if self.parent.get(block) in blocks else None

    def overlap(self, mine, theirs):
        """两组块里相撞的：同一块，或一边是另一边的大块。回 [(mine 的, theirs 的)]。"""
        return sorted((a, b) for a in mine for b in theirs
                      if a == b or self.parent.get(a) == b or self.parent.get(b) == a)

    def subs(self, block):
        return sorted(sub for sub, top in self.parent.items() if top == block)

    def label(self, block):
        if block in self.guessed:
            return f'{block}（没有分块说明，按目录算）'
        doc = self.docs.get(block)
        return f'{block}（{doc}）' if doc else block

    def by_size(self, limit=20):
        """全部的块按文件数从多到少排（块名认不出时列给对方挑），回 [(块, 份数)]。"""
        return sorted(((block, len(paths)) for block, paths in self.blocks.items()),
                      key=lambda pair: -pair[1])[:limit]

    def named(self, text):
        """一段字里点了名的块（【块】那一节），一项一项认：按顿号、逗号、分号、冒号、空白切开，括号里的说明不算，反引号括着的整个算一项。
        一项要正好是块的全名、全仓唯一的短名（归属表的块名，至少两个字），或「大块/小块」这种全名的尾巴；
        正文里顺带出现的字不算（「只改这个文件」不会认成界面那块「文件」）。回 (认到的块, 认不准的项 {项: 候选})。"""
        text = re.sub(r'（[^（）\n]*）|\([^()\n]*\)', ' ', text)
        items = re.findall(r'`([^`\n]+)`', text) + re.split(r'[、，,；;：:。\s]+', re.sub(r'`[^`\n]*`', ' ', text))
        names = set(self.blocks) | set(self.docs)
        found, unsure = [], {}
        for item in dict.fromkeys(item.strip('/') for item in items):
            if item in names:
                hits = [item]
            elif len(item) < 2:
                continue
            elif '/' in item:
                hits = sorted(name for name in names if name.endswith('/' + item))
            else:
                hits = sorted(self.short.get(item, ()))
            if len(hits) == 1:
                found.append(hits[0])
            elif hits:
                unsure[item] = hits
        found = [block for block in found if not any(self.parent.get(other) == block for other in found)]
        return list(dict.fromkeys(found)), unsure
