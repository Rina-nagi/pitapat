// src/ 分块规矩的测试：读 src/ARCHITECTURE.md（唯一一份块表/方向/欠账表），
// 守两件事——每个文件都归且只归一块、方向只往下引（欠账全在表上）。
// ⛔ 这份测试里不另写块表或方向；改规矩就改 src/ARCHITECTURE.md。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { sourceFiles, importsWithLinesOf, relativeTarget, display } = require('./arch-test-utils');

const repoRoot = path.join(__dirname, '..');
const srcRoot = path.join(repoRoot, 'src');

// ── 解析 src/ARCHITECTURE.md ──────────────────────────────────────
function parseArchitecture(text) {
  const parseViolations = [];
  const lines = text.split('\n');

  // 找「## name」段：返回 found、正文、正文首行在原文的行号（1-based）。段缺失和「段在但表项读不出」分开报。
  const section = (name) => {
    const headRe = new RegExp('^## ' + name + '[^\\n]*$');
    const headIndex = lines.findIndex((line) => headRe.test(line));
    if (headIndex === -1) return { found: false, bodyLines: [], startLine: 0, headLine: 0 };
    let endIndex = lines.length;
    for (let i = headIndex + 1; i < lines.length; i += 1) {
      if (/^## /.test(lines[i])) { endIndex = i; break; }
    }
    return { found: true, bodyLines: lines.slice(headIndex + 1, endIndex), startLine: headIndex + 2, headLine: headIndex + 1 };
  };

  // 列表记号开头的行都算表项：-、*、+，或 1. 这类数字加点（传入前已 trim）
  const LIST_ITEM_RE = /^(?:[-*+]|\d+\.)\s/;

  // 方向：段缺失（缺段没有行可指，写明缺哪段）或读不出链（报方向那一行的行号）都当场红
  let order = [];
  let orderLine = null;
  let orderLineNo = 0;
  const directionSection = section('方向');
  if (!directionSection.found) {
    parseViolations.push('src/ARCHITECTURE.md 缺「## 方向」段——读不出来宁可红，不许悄悄跳过方向检查');
  } else {
    const orderLineIndex = directionSection.bodyLines.findIndex((line) => line.trim().includes(' > '));
    if (orderLineIndex !== -1) {
      orderLine = directionSection.bodyLines[orderLineIndex].trim();
      orderLineNo = directionSection.startLine + orderLineIndex;
      order = orderLine.split(' > ').map((name) => name.trim());
    } else {
      // 找不到含「 > 」的行：段里第一个非空行最可能就是写坏的那条方向链，报它；段全空才报段标题行
      const firstTextIndex = directionSection.bodyLines.findIndex((line) => line.trim().length > 0);
      const badLineNo = firstTextIndex === -1 ? directionSection.headLine : directionSection.startLine + firstTextIndex;
      parseViolations.push(`src/ARCHITECTURE.md「## 方向」第 ${badLineNo} 行读不出方向链（要有一行「块 > 块 > …」）——读不出来宁可红，不许悄悄跳过方向检查`);
    }
  }

  // 文件归属表：段缺失当场红；「- 」开头的行必须是「- src/路径」，否则报坏行带行号
  const blocks = new Map();
  const assignmentSection = section('文件归属表');
  if (!assignmentSection.found) {
    parseViolations.push('src/ARCHITECTURE.md 缺「## 文件归属表」段——归属表读不出来宁可红');
  } else {
    let currentBlock = null;
    const subBlocks = new Map();
    assignmentSection.bodyLines.forEach((line, index) => {
      const lineNo = assignmentSection.startLine + index;
      const trimmed = line.trim();
      const raw = line.trimEnd();
      const subMatch = raw.match(/^#### ([^（(]+?)\s*$/);
      if (subMatch) {
        const sub = subMatch[1].trim();
        if (!currentBlock) {
          parseViolations.push(`src/ARCHITECTURE.md「## 文件归属表」第 ${lineNo} 行「${trimmed}」不在任何「### 块」下面`);
          return;
        }
        const subs = subBlocks.get(currentBlock) || new Set();
        if (subs.size === 0 && blocks.get(currentBlock).length) {
          parseViolations.push(`src/ARCHITECTURE.md「## 文件归属表」第 ${lineNo} 行：块「${currentBlock}」分了小块，第一个「####」前面还挂着文件——分了小块的，文件都挂在小块下面`);
        }
        if (subs.has(sub)) {
          parseViolations.push(`src/ARCHITECTURE.md「## 文件归属表」第 ${lineNo} 行「${trimmed}」：小块「${sub}」在「${currentBlock}」里前面已经有一节了`);
        }
        subBlocks.set(currentBlock, subs.add(sub));
        return;
      }
      const headMatch = raw.match(/^### ([^（(]+?)\s*$/);
      if (headMatch) {
        currentBlock = headMatch[1].trim();
        if (blocks.has(currentBlock)) {
          parseViolations.push(`src/ARCHITECTURE.md「## 文件归属表」第 ${lineNo} 行「${trimmed}」：块「${currentBlock}」前面已经有一节了——一块只许一节`);
        } else {
          blocks.set(currentBlock, []);
        }
        return;
      }
      // 认块的工具（block-of）只认顶格、带空格的「###」「####」「- 」：认不成的一律报，不许悄悄跳过让下面的文件落进上一块
      const indented = raw !== trimmed;
      if (/^#/.test(trimmed)) {
        const isSub = /^####/.test(trimmed);
        if (!isSub) currentBlock = null;
        const want = indented ? '行首有空格，标题要顶格写' : isSub ? '要「#### 小块名」' : '要「### 块名」';
        parseViolations.push(`src/ARCHITECTURE.md「## 文件归属表」第 ${lineNo} 行读不出${isSub ? '小块' : '块'}标题：「${trimmed}」（${want}）`);
        return;
      }
      if (LIST_ITEM_RE.test(trimmed)) {
        const fileMatch = raw.match(/^- (src\/\S+)\s*$/);
        if (!fileMatch) {
          parseViolations.push(`src/ARCHITECTURE.md「## 文件归属表」第 ${lineNo} 行读不出：「${trimmed}」（${indented ? '行首有空格，表项要顶格写' : '要「- src/路径」'}）`);
        } else if (!currentBlock) {
          parseViolations.push(`src/ARCHITECTURE.md「## 文件归属表」第 ${lineNo} 行「${trimmed}」不在任何「### 块」下面`);
        } else {
          blocks.get(currentBlock).push(fileMatch[1]);
        }
      } else if (trimmed.includes('（空）')) {
        parseViolations.push(`src/ARCHITECTURE.md「## 文件归属表」第 ${lineNo} 行写着「（空）」——归属表要列出全部文件，没有「（空）」这种写法`);
      }
    });
  }

  if (orderLine) {
    const blockNames = [...blocks.keys()];
    const missing = blockNames.filter((name) => !order.includes(name));
    const extra = order.filter((name) => !blockNames.includes(name));
    const duplicated = order.filter((name, index) => order.indexOf(name) !== index);
    if (missing.length > 0 || extra.length > 0 || duplicated.length > 0) {
      const parts = [];
      if (missing.length > 0) parts.push(`方向链缺：${missing.join('、')}`);
      if (extra.length > 0) parts.push(`方向链多出归属表没有的：${extra.join('、')}`);
      if (duplicated.length > 0) parts.push(`方向链重复：${[...new Set(duplicated)].join('、')}`);
      parseViolations.push(`src/ARCHITECTURE.md 第 ${orderLineNo} 行方向链和归属表的块对不上（${parts.join('；')}）——方向链要正好是归属表那几块、各一次`);
    }
  }

  // 欠账表的表段解析：列表记号开头的行（- * + 1.）都算表项，逐个对格式，
  // 对不上报行号+原文；「（空）」只在一张表没有任何表项时才合法，和表项同时在要报「（空）」那行的行号；
  // 空表没明写「（空）」要报段标题行号。
  const parseSimpleTable = (sec, tableName, itemRe, formatHint, emptyWording) => {
    const items = [];
    let hasListMarker = false;
    let emptyMarkLine = null;
    sec.bodyLines.forEach((line, index) => {
      const lineNo = sec.startLine + index;
      const trimmed = line.trim();
      if (LIST_ITEM_RE.test(trimmed)) {
        hasListMarker = true;
        const itemMatch = trimmed.match(itemRe);
        if (!itemMatch) {
          parseViolations.push(`src/ARCHITECTURE.md「## ${tableName}」第 ${lineNo} 行读不出：「${trimmed}」（要「${formatHint}」）`);
        } else {
          items.push(itemMatch);
        }
      } else if (emptyMarkLine === null && trimmed.includes('（空）')) {
        emptyMarkLine = lineNo;
      }
    });
    if (!hasListMarker && emptyMarkLine === null) {
      parseViolations.push(`src/ARCHITECTURE.md「## ${tableName}」（第 ${sec.headLine} 行）是空的但没明写「（空）」——${emptyWording}`);
    }
    if (hasListMarker && emptyMarkLine !== null) {
      parseViolations.push(`src/ARCHITECTURE.md「## ${tableName}」第 ${emptyMarkLine} 行的「（空）」和表项同时在——「（空）」只在一张表没有任何表项时才合法`);
    }
    return items;
  };

  // 欠账表：段缺失当场红；表项要「- X -> Y」；空表只有在明写「（空）」时才算合法的空
  const debts = [];
  const debtsSection = section('欠账表');
  if (!debtsSection.found) {
    parseViolations.push('src/ARCHITECTURE.md 缺「## 欠账表」段——欠账表读不出来宁可红');
  } else {
    for (const debtMatch of parseSimpleTable(debtsSection, '欠账表', /^- (\S+) -> (\S+)\s*$/, '- src/路径 -> src/路径', '合法的空要写明，不然分不清是还清了还是表坏了')) {
      debts.push({ from: debtMatch[1], to: debtMatch[2] });
    }
  }

  // 联动文件：可以没有这一段；有就要「- src/路径」
  const linkedFiles = [];
  const linkedSection = section('联动文件');
  if (linkedSection.found) {
    for (const linkedMatch of parseSimpleTable(linkedSection, '联动文件', /^- (src\/\S+)\s*$/, '- src/路径', '没有要登的表就把这一段删掉')) {
      linkedFiles.push(linkedMatch[1]);
    }
  }

  return { order, blocks, debts, linkedFiles, parseViolations };
}

function loadArchitecture(root) {
  return parseArchitecture(fs.readFileSync(path.join(root, 'src', 'ARCHITECTURE.md'), 'utf8'));
}

// ── 归属表：每个文件都归且只归一块 ───────────────────────────────
function assignmentViolations(root, doc) {
  const violations = [];
  const actual = sourceFiles(path.join(root, 'src'), /\.(m?js|json)$/).map((file) => display(root, file));
  const listed = [];
  for (const [block, files] of doc.blocks) {
    for (const file of files) listed.push({ file, block });
  }

  for (const file of actual) {
    if (!listed.some((entry) => entry.file === file)) {
      violations.push(`${file} 不在 src/ARCHITECTURE.md 的文件归属表里——新开的文件照「改它的理由」归一块写进表`);
    }
  }
  for (const entry of listed) {
    if (!actual.includes(entry.file)) {
      violations.push(`归属表里的 ${entry.file}（${entry.block}）在 src/ 下不存在——文件没了就从表上划掉`);
    }
  }
  const seen = new Map();
  for (const entry of listed) {
    if (seen.has(entry.file)) {
      violations.push(`${entry.file} 归了两次（${seen.get(entry.file)}、${entry.block}）——一个文件只能归一块`);
    } else {
      seen.set(entry.file, entry.block);
    }
  }
  for (const file of doc.linkedFiles) {
    if (/\.(m?js|json)$/.test(file)) {
      violations.push(`「联动文件」里的 ${file} 是代码——登在那儿就不归块了，代码照「改它的理由」归进归属表`);
    } else if (!fs.existsSync(path.join(root, file))) {
      violations.push(`「联动文件」里的 ${file} 不存在——文件没了就从表上划掉`);
    }
  }
  return violations;
}

// ── 方向：只许上引下；欠账全在表上、表上全是真欠账 ───────────────
function directionViolations(root, doc) {
  const violations = [];
  const fileBlock = new Map();
  for (const [block, files] of doc.blocks) {
    for (const file of files) fileBlock.set(file, block);
  }
  const rank = (block) => doc.order.indexOf(block);
  const debtKey = (from, to) => `${from} -> ${to}`;
  const debts = new Set(doc.debts.map((entry) => debtKey(entry.from, entry.to)));
  const found = new Set();

  const actual = sourceFiles(path.join(root, 'src'), /\.m?js$/).map((file) => display(root, file));
  const actualSet = new Set(actual.map((file) => path.join(root, file)));
  for (const file of actual) {
    const fromBlock = fileBlock.get(file);
    if (!fromBlock) continue;
    for (const ref of importsWithLinesOf(path.join(root, file))) {
      const target = relativeTarget(path.join(root, file), ref.specifier);
      if (!target) continue;
      const resolved = resolveSource(target, actualSet);
      if (!resolved) continue;
      const targetDisplay = display(root, resolved);
      const toBlock = fileBlock.get(targetDisplay);
      if (!toBlock || toBlock === fromBlock) continue;
      if (rank(fromBlock) > rank(toBlock)) {
        const key = debtKey(file, targetDisplay);
        if (debts.has(key)) {
          found.add(key);
        } else {
          violations.push(
            `${file}:${ref.line} 从「${fromBlock}」往上引「${toBlock}」的 ${targetDisplay}——方向只许上面的引下面的；` +
            `已经存在又一时还不了的，写进欠账表，不许新欠`,
          );
        }
      }
    }
  }

  for (const key of debts) {
    if (!found.has(key)) {
      violations.push(`欠账表里的 ${key} 在代码里已经没有了——还了就从表上划掉，表只会变短`);
    }
  }
  return violations;
}

function resolveSource(target, actualSet) {
  if (path.extname(target)) return actualSet.has(target) ? target : null;
  for (const candidate of [target + '.js', target + '.mjs', path.join(target, 'index.js'), path.join(target, 'index.mjs')]) {
    if (actualSet.has(candidate)) return candidate;
  }
  return null;
}

// ── 真树断言 ─────────────────────────────────────────────────────
function assertClean(label, inspect, root, doc) {
  const violations = inspect(root, doc);
  assert.equal(violations.length, 0, `${label}:\n- ${violations.join('\n- ')}`);
}

test('归属表：src/ 每个文件都归且只归一块', () => {
  assertClean('归属表', assignmentViolations, repoRoot, loadArchitecture(repoRoot));
});

test('方向：只许上引下，欠账全在表上、表上全是真欠账', () => {
  assertClean('方向', directionViolations, repoRoot, loadArchitecture(repoRoot));
});

test('文档读得出：方向链、七块、欠账表都读得出来', () => {
  const doc = loadArchitecture(repoRoot);
  assert.deepEqual(doc.parseViolations, [], `文档解析问题：${doc.parseViolations.join(' | ')}`);
  assert.equal(doc.order.length, doc.blocks.size, '方向链和归属表要是同一组块');
});

// ── 假树红绿：临时目录造小 src/ + 小 ARCHITECTURE.md 喂同一段检查 ──
function makeTree(t, files, docText) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'src-arch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(root, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  fs.writeFileSync(path.join(root, 'src', 'ARCHITECTURE.md'), docText);
  return root;
}

const miniDoc = `## 方向

门口 > 底座

## 文件归属表

### 门口

- src/gate.js

### 底座

- src/base.js

## 欠账表

（空）
`;

test('假树绿：归属、方向都干净时两种检查都过', (t) => {
  const root = makeTree(t, {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': 'module.exports = 1;\n',
  }, miniDoc);
  const doc = loadArchitecture(root);
  assert.deepEqual(assignmentViolations(root, doc), []);
  assert.deepEqual(directionViolations(root, doc), []);
});

test('假树：「联动文件」登在的表不归块、不用进归属表；登代码、登不存在的文件，各报各的', (t) => {
  const files = { 'src/gate.js': "require('./base.js');\n", 'src/base.js': 'module.exports = 1;\n', 'src/lib/table.tsv': 'a\n' };
  const withLinked = (items) => `${miniDoc}\n## 联动文件\n\n${items.map((item) => `- ${item}`).join('\n')}\n`;
  const green = makeTree(t, files, withLinked(['src/lib/table.tsv']));
  const greenDoc = loadArchitecture(green);
  assert.deepEqual(greenDoc.parseViolations, []);
  assert.deepEqual(greenDoc.linkedFiles, ['src/lib/table.tsv']);
  assert.deepEqual(assignmentViolations(green, greenDoc), []);

  const red = makeTree(t, files, withLinked(['src/lib/table.tsv', 'src/base.js', 'src/lib/gone.tsv']));
  const redViolations = assignmentViolations(red, loadArchitecture(red));
  assert.equal(redViolations.length, 2, redViolations.join('\n'));
  assert.match(redViolations[0], /src\/base\.js 是代码/);
  assert.match(redViolations[1], /src\/lib\/gone\.tsv 不存在/);
});

test('假树红：文件不在归属表里、表里的文件不存在、一个文件归两块，各报各的', (t) => {
  const root = makeTree(t, {
    'src/gate.js': "require('./base.js');\nrequire('./stray.js');\n",
    'src/base.js': 'module.exports = 1;\n',
    'src/stray.js': 'module.exports = 2;\n',
  }, miniDoc.replace('### 门口\n\n- src/gate.js\n', '### 门口\n\n- src/gate.js\n\n- src/base.js\n\n- src/ghost.js\n'));
  const violations = assignmentViolations(root, loadArchitecture(root));
  assert.ok(violations.some((v) => v.includes('src/stray.js') && v.includes('不在')), `缺漏要报：${violations}`);
  assert.ok(violations.some((v) => v.includes('src/ghost.js') && v.includes('不存在')), `虚挂要报：${violations}`);
  assert.ok(violations.some((v) => v.includes('src/base.js') && v.includes('归了两次')), `双归要报：${violations}`);
});

test('假树红：新欠一条下引上要报（点文件点行），注释里和字符串拼的不算', (t) => {
  const root = makeTree(t, {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': [
      "const x = 1;\n",
      "require('./gate.js');\n",                       // 第 2 行：底座引门口，新欠账
      "// require('./gate.js') 注释里的不算\n",
      "const p = './ga' + 'te.js';\n",                 // 字符串拼出来的不算
      "this.require('./gate.js');\n",                 // 方法调用不算（字面量参数也不是模块引用）
      "this. require('./gate.js');\n",                // 点后有空白的方法调用也不算
      'module.exports = x;\n',
    ].join(''),
  }, miniDoc);
  const violations = directionViolations(root, loadArchitecture(root));
  assert.equal(violations.length, 1, `只报真欠账一条：${violations.join(' | ')}`);
  assert.ok(violations[0].includes('src/base.js:2') && violations[0].includes('src/gate.js'), `点文件点行：${violations[0]}`);
});

test('假树红：字符串里写着的 require 示例也算一条（修订 2：宁可多红不许漏，不去字符串）', (t) => {
  const root = makeTree(t, {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': [
      "const x = 1;\n",
      "const example = \"require('./gate.js')\";\n",  // 第 2 行：字符串示例，修订 2 下故意计入
      'module.exports = x;\n',
    ].join(''),
  }, miniDoc);
  const violations = directionViolations(root, loadArchitecture(root));
  assert.equal(violations.length, 1, `字符串示例也要算一条：${violations.join(' | ')}`);
  assert.ok(violations[0].includes('src/base.js:2'), `点文件点行：${violations[0]}`);
});

test('假树红：空表要明写「（空）」——欠账表空但没写要报（报段标题行号）', (t) => {
  const emptyDocNoMark = miniDoc.replace('## 欠账表\n\n（空）\n', '## 欠账表\n');
  const root = makeTree(t, {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': 'module.exports = 1;\n',
  }, emptyDocNoMark);
  const pv = loadArchitecture(root).parseViolations;
  assert.ok(pv.some((v) => v.includes('欠账表') && v.includes('（空）') && /第 \d+ 行/.test(v)), `空表没明写要报段标题行号：${pv}`);
});

test('假树红：非空表里混一行坏行要报——* + 1. 开头的行也算表项，对不上格式就红（带行号带原文）', (t) => {
  // 欠账表：登记了一条好的，又留一行 * 坏行
  const mixed = miniDoc.replace('## 欠账表\n\n（空）\n', '## 欠账表\n\n- src/base.js -> src/gate.js\n\n* src/base.js => src/gate.js\n');
  const root1 = makeTree(t, {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': "require('./gate.js');\nmodule.exports = 1;\n",
  }, mixed);
  const pv1 = loadArchitecture(root1).parseViolations;
  assert.ok(
    pv1.some((v) => v.includes('欠账表') && /第 \d+ 行读不出/.test(v) && v.includes('* src/base.js => src/gate.js')),
    `非空表里的 * 坏行要带行号带原文报：${pv1}`,
  );

  // + 开头和 1. 开头的行同样算表项
  const plusLine = miniDoc.replace('## 欠账表\n\n（空）\n', '## 欠账表\n\n- src/base.js -> src/gate.js\n\n+ src/base.js => src/gate.js\n');
  const root2 = makeTree(t, {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': "require('./gate.js');\nmodule.exports = 1;\n",
  }, plusLine);
  const pv2 = loadArchitecture(root2).parseViolations;
  assert.ok(
    pv2.some((v) => v.includes('欠账表') && /第 \d+ 行读不出/.test(v) && v.includes('+ src/base.js => src/gate.js')),
    `非空表里的 + 坏行要带行号带原文报：${pv2}`,
  );

  const numbered = miniDoc.replace('## 欠账表\n\n（空）\n', '## 欠账表\n\n1. src/base.js -> src/gate.js\n');
  const root3 = makeTree(t, {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': 'module.exports = 1;\n',
  }, numbered);
  const pv3 = loadArchitecture(root3).parseViolations;
  assert.ok(
    pv3.some((v) => v.includes('欠账表') && /第 \d+ 行读不出/.test(v) && v.includes('1. src/base.js')),
    `数字加点的行也算表项，格式对不上要报：${pv3}`,
  );
});

test('假树红：「（空）」和表项同时在也算坏——报「（空）」那一行的行号（验收形状二）', (t) => {
  // （空） + 一条好表项
  const emptyPlusGood = miniDoc.replace('## 欠账表\n\n（空）\n', '## 欠账表\n\n（空）\n\n- src/base.js -> src/gate.js\n');
  const root1 = makeTree(t, {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': "require('./gate.js');\nmodule.exports = 1;\n",
  }, emptyPlusGood);
  const pv1 = loadArchitecture(root1).parseViolations;
  assert.ok(
    pv1.some((v) => v.includes('欠账表') && /第 \d+ 行/.test(v) && v.includes('（空）') && v.includes('同时在')),
    `（空）和好表项同时在要报（空）那行的行号：${pv1}`,
  );

  // （空） + 一行坏行：坏行和（空）共存各报各的
  const emptyPlusBad = miniDoc.replace('## 欠账表\n\n（空）\n', '## 欠账表\n\n（空）\n\n* 随手一行\n');
  const root2 = makeTree(t, {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': 'module.exports = 1;\n',
  }, emptyPlusBad);
  const pv2 = loadArchitecture(root2).parseViolations;
  assert.ok(
    pv2.some((v) => v.includes('欠账表') && /第 \d+ 行读不出/.test(v) && v.includes('* 随手一行')),
    `坏行本身要带行号报：${pv2}`,
  );
  assert.ok(
    pv2.some((v) => v.includes('欠账表') && v.includes('（空）') && v.includes('同时在')),
    `（空）和坏行同时在也要报：${pv2}`,
  );
});

test('假树红：模板字符串 ${} 插值里的静态 require 是真依赖，要报（点文件点行）', (t) => {
  const root = makeTree(t, {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': [
      "const x = 1;\n",
      "const msg = `result: ${require('./gate.js')}`;\n",  // 第 2 行：插值里的 require 是代码
      'module.exports = x;\n',
    ].join(''),
  }, miniDoc);
  const violations = directionViolations(root, loadArchitecture(root));
  assert.equal(violations.length, 1, `插值里的真依赖要报一条：${violations.join(' | ')}`);
  assert.ok(violations[0].includes('src/base.js:2') && violations[0].includes('src/gate.js'), `点文件点行：${violations[0]}`);
});

test('假树红：坏表项带行号报——删欠账表标题、欠账箭头写坏', (t) => {
  const noDebtsTitle = miniDoc.replace('## 欠账表\n', '');
  const root1 = makeTree(t, {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': 'module.exports = 1;\n',
  }, noDebtsTitle);
  const pv1 = loadArchitecture(root1).parseViolations;
  assert.ok(pv1.some((v) => v.includes('欠账表') && v.includes('段')), `缺欠账表段要报：${pv1}`);

  const badArrow = miniDoc.replace('## 欠账表\n', '## 欠账表\n\n- src/base.js => src/gate.js\n');
  const root2 = makeTree(t, {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': 'module.exports = 1;\n',
  }, badArrow);
  const pv2 = loadArchitecture(root2).parseViolations;
  assert.ok(pv2.some((v) => v.includes('欠账表') && /第 \d+ 行读不出/.test(v)), `坏箭头要带行号报：${pv2}`);

});

test('假树红：方向行读不出来时测试当场红（不许悄悄跳过方向检查）', (t) => {
  const brokenDoc = miniDoc.replace('门口 > 底座', '门口 → 底座');
  const root = makeTree(t, {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': "require('./gate.js');\nmodule.exports = 1;\n",
  }, brokenDoc);
  const doc = loadArchitecture(root);
  assert.ok(
    doc.parseViolations.some((v) => v.includes('读不出方向链') && v.includes('第 3 行')),
    `方向行读不出要报那一行自己的行号（miniDoc 的方向链在第 3 行）：${doc.parseViolations}`,
  );
});

test('假树红：方向链和归属表的块对不上时测试当场红', (t) => {
  const mismatchedDoc = miniDoc.replace('### 底座', '### 仓库');
  const root = makeTree(t, {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': 'module.exports = 1;\n',
  }, mismatchedDoc);
  const doc = loadArchitecture(root);
  assert.ok(
    doc.parseViolations.some((v) => v.includes('对不上') && v.includes('仓库') && v.includes('第 3 行')),
    `块名不齐要报方向链那一行的行号（miniDoc 的方向链在第 3 行）：${doc.parseViolations}`,
  );
});

test('假树绿转红：欠账表登记了的下引上放行；表上虚挂一条要报', (t) => {
  const docWithDebt = miniDoc.replace('## 欠账表\n', '## 欠账表\n\n- src/base.js -> src/gate.js\n');
  const root = makeTree(t, {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': "require('./gate.js');\nmodule.exports = 1;\n",
  }, docWithDebt);
  assert.deepEqual(directionViolations(root, loadArchitecture(root)), [], '登记过的欠账放行');

  const rootStale = makeTree(t, {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': 'module.exports = 1;\n',
  }, docWithDebt);
  const violations = directionViolations(rootStale, loadArchitecture(rootStale));
  assert.ok(violations.some((v) => v.includes('src/base.js -> src/gate.js') && v.includes('已经没有了')), `虚挂要报：${violations}`);
});

test('假树红：读不出的块标题不许把下面的文件悄悄算进上一块；一块写两节、带个数的老写法读不出，各报各的', (t) => {
  const files = {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': 'module.exports = 1;\n',
  };
  // 「### 门口（新增）」：读不出标题，下面那行不归任何块，也不能算进底座
  const oddHead = miniDoc.replace('- src/base.js\n', '- src/base.js\n\n### 门口（新增）\n\n- src/gate2.js\n');
  const pv1 = loadArchitecture(makeTree(t, { ...files, 'src/gate2.js': 'module.exports = 2;\n' }, oddHead)).parseViolations;
  assert.ok(pv1.some((v) => v.includes('读不出块标题') && v.includes('门口（新增）')), `读不出的标题要报：${pv1}`);
  assert.ok(pv1.some((v) => v.includes('src/gate2.js') && v.includes('不在任何')), `它下面那行不许悄悄归进上一块：${pv1}`);

  // 同一块写两节
  const twice = miniDoc.replace('### 底座', '### 门口\n\n- src/gate3.js\n\n### 底座');
  const pv2 = loadArchitecture(makeTree(t, { ...files, 'src/gate3.js': 'module.exports = 3;\n' }, twice)).parseViolations;
  assert.ok(pv2.some((v) => v.includes('块「门口」前面已经有一节了')), `一块两节要报：${pv2}`);

  // 标题后面再带括号的老写法（以前写文件个数）读不出块标题，报带行号
  const counted = miniDoc.replace('### 底座', '### 底座（1）');
  const pv3 = loadArchitecture(makeTree(t, files, counted)).parseViolations;
  assert.ok(
    pv3.some((v) => v.includes('读不出块标题') && v.includes('底座（1）') && /第 \d+ 行/.test(v)),
    `带个数的老写法要报读不出：${pv3}`,
  );
});

test('假树红：分了小块的块，文件都挂在小块下面；小块重名、小块写在块外面、读不出的小块标题，各报各的', (t) => {
  const files = {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': 'module.exports = 1;\n',
    'src/base2.js': 'module.exports = 2;\n',
    'src/names.json': '{}\n',
  };
  const subbed = miniDoc.replace('### 底座\n\n- src/base.js\n', '### 底座\n\n#### 配置\n\n- src/base.js\n- src/names.json\n\n#### 日志\n\n- src/base2.js\n');
  const good = makeTree(t, files, subbed);
  const doc = loadArchitecture(good);
  assert.deepEqual(doc.parseViolations, [], '小块写对了不报');
  assert.deepEqual(doc.blocks.get('底座'), ['src/base.js', 'src/names.json', 'src/base2.js'], '小块里的文件都算进它的块（方向按块算）');
  assert.deepEqual(assignmentViolations(good, doc), [], '.json 登记了就不报');

  const strayRoot = makeTree(t, { ...files, 'src/stray.json': '{}\n' }, subbed);
  assert.ok(assignmentViolations(strayRoot, loadArchitecture(strayRoot))
    .some((v) => v.includes('src/stray.json') && v.includes('不在')), '.json 没登记要报');

  const before = subbed.replace('### 底座\n\n#### 配置', '### 底座\n\n- src/base2.js\n\n#### 配置').replace('#### 日志\n\n- src/base2.js\n', '#### 日志\n');
  const pv1 = loadArchitecture(makeTree(t, files, before)).parseViolations;
  assert.ok(pv1.some((v) => v.includes('块「底座」分了小块，第一个「####」前面还挂着文件')), `小块前面挂文件要报：${pv1}`);

  const twice = subbed.replace('#### 日志', '#### 配置');
  const pv2 = loadArchitecture(makeTree(t, files, twice)).parseViolations;
  assert.ok(pv2.some((v) => v.includes('小块「配置」在「底座」里前面已经有一节了')), `小块重名要报：${pv2}`);

  const outside = subbed.replace('## 文件归属表\n\n### 门口', '## 文件归属表\n\n#### 散的\n\n### 门口');
  const pv3 = loadArchitecture(makeTree(t, files, outside)).parseViolations;
  assert.ok(pv3.some((v) => v.includes('「#### 散的」不在任何「### 块」下面')), `小块写在块外面要报：${pv3}`);

  const odd = subbed.replace('#### 日志', '#### 日志（1）');
  const pv4 = loadArchitecture(makeTree(t, files, odd)).parseViolations;
  assert.ok(pv4.some((v) => v.includes('读不出小块标题') && v.includes('日志（1）')), `读不出的小块标题要报：${pv4}`);
});

test('假树红：标题和表项要顶格，以 # 开头认不成标题的都报读不出（认块的工具只认顶格，缩进的它会跳过）', (t) => {
  const files = {
    'src/gate.js': "require('./base.js');\n",
    'src/base.js': 'module.exports = 1;\n',
    'src/base2.js': 'module.exports = 2;\n',
  };
  const subbed = miniDoc.replace('### 底座\n\n- src/base.js\n', '### 底座\n\n#### 配置\n\n- src/base.js\n\n#### 日志\n\n- src/base2.js\n');
  const parse = (doc) => loadArchitecture(makeTree(t, files, doc)).parseViolations;

  const subIndent = parse(subbed.replace('#### 日志', ' #### 日志'));
  assert.ok(subIndent.some((v) => v.includes('读不出小块标题') && v.includes('#### 日志') && v.includes('行首有空格')), `缩进的小块标题要报：${subIndent}`);

  const blockIndent = parse(subbed.replace('### 底座', '  ### 底座'));
  assert.ok(blockIndent.some((v) => v.includes('读不出块标题') && v.includes('### 底座') && v.includes('行首有空格')), `缩进的块标题要报：${blockIndent}`);

  const itemIndent = parse(subbed.replace('- src/base2.js', '  - src/base2.js'));
  assert.ok(itemIndent.some((v) => v.includes('读不出') && v.includes('src/base2.js') && v.includes('行首有空格')), `缩进的表项要报：${itemIndent}`);

  const noSpace = parse(subbed.replace('#### 日志', '####日志').replace('### 门口', '###门口'));
  assert.ok(noSpace.some((v) => v.includes('读不出小块标题') && v.includes('####日志')), `少空格的小块标题要报：${noSpace}`);
  assert.ok(noSpace.some((v) => v.includes('读不出块标题') && v.includes('###门口')), `少空格的块标题要报：${noSpace}`);
});
