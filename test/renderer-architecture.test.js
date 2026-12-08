const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { RENDERER, VITE_CONFIGS, rendererFiles, loadReaders, edgesOf } = require('./renderer-import-graph.cjs');

const repoRoot = path.join(__dirname, '..');
const DOC = 'desktop/renderer/ARCHITECTURE.md';
const LIST_ITEM = /^(?:[-*+]|\d+\.)\s/;
const SEPARATE = '（互相不引）';

function parseArchitecture(text) {
  const problems = [];
  const lines = text.split('\n');
  const section = name => {
    const head = lines.findIndex(line => line.trim() === `## ${name}`);
    if (head === -1) return null;
    let end = lines.findIndex((line, index) => index > head && /^## /.test(line));
    if (end === -1) end = lines.length;
    return { head: head + 1, body: lines.slice(head + 1, end).map((line, index) => ({ no: head + 2 + index, text: line.trim() })) };
  };
  const missing = name => problems.push(`${DOC} 缺「## ${name}」段——读不出来宁可红，不许悄悄跳过`);

  const layers = [];
  const direction = section('方向');
  if (!direction) missing('方向');
  else {
    const order = direction.body.find(line => line.text.startsWith('四层从上到下：'));
    const names = order ? order.text.slice('四层从上到下：'.length).split(' > ').map(name => name.trim()) : [];
    if (!order || names.length < 2 || names.some(name => !name)) problems.push(`${DOC}「## 方向」第 ${order ? order.no : direction.head} 行读不出层的先后（要一行「四层从上到下：层 > 层 > …」）`);
    for (const line of direction.body.filter(line => LIST_ITEM.test(line.text))) {
      const match = line.text.match(/^- ([^：（]+?)(（互相不引）)?：(.+)$/);
      if (!match) { problems.push(`${DOC}「## 方向」第 ${line.no} 行读不出：「${line.text}」（要「- 层：块 > 块」或「- 层${SEPARATE}：块、块」）`); continue; }
      const separate = Boolean(match[2]);
      const blocks = match[3].split(separate ? '、' : ' > ').map(name => name.trim());
      if (blocks.some(name => !name || /[>、]/.test(name))) { problems.push(`${DOC}「## 方向」第 ${line.no} 行的块列不出来：「${line.text}」`); continue; }
      layers.push({ name: match[1].trim(), separate, blocks, no: line.no });
    }
    const listed = layers.map(layer => layer.name);
    if (order && names.join('|') !== listed.join('|')) problems.push(`${DOC}「## 方向」第 ${order.no} 行的层（${names.join('、')}）和下面逐层那几行（${listed.join('、') || '一行也没读到'}）对不上`);
  }

  const blocks = new Map();
  const table = section('文件归属表');
  if (!table) missing('文件归属表');
  else {
    let current = null;
    for (const line of table.body) {
      const head = line.text.match(/^### (\S+)$/);
      if (head) {
        current = head[1];
        if (blocks.has(current)) { problems.push(`${DOC}「## 文件归属表」第 ${line.no} 行：块「${current}」前面已经有一节了——一块只许一节`); current = null; }
        else blocks.set(current, []);
      } else if (/^#{3,}/.test(line.text)) {
        current = null;
        problems.push(`${DOC}「## 文件归属表」第 ${line.no} 行读不出块标题：「${line.text}」（要「### 块名」）`);
      } else if (LIST_ITEM.test(line.text)) {
        const file = line.text.match(/^- ((?:src|mobile)\/\S+)$/);
        if (!file) problems.push(`${DOC}「## 文件归属表」第 ${line.no} 行读不出：「${line.text}」（要「- src/路径」或「- mobile/路径」）`);
        else if (!current) problems.push(`${DOC}「## 文件归属表」第 ${line.no} 行「${line.text}」不在任何读得出的「### 块」下面`);
        else blocks.get(current).push(file[1]);
      }
    }
  }

  if (direction && table) {
    const chained = layers.flatMap(layer => layer.blocks), named = [...blocks.keys()];
    const lacking = named.filter(name => !chained.includes(name)), extra = chained.filter(name => !named.includes(name));
    const twice = chained.filter((name, index) => chained.indexOf(name) !== index);
    if (lacking.length || extra.length || twice.length) {
      problems.push(`${DOC}「## 方向」的块和「## 文件归属表」的块对不上（${[
        lacking.length && `方向里缺：${lacking.join('、')}`, extra.length && `方向里多出归属表没有的：${extra.join('、')}`, twice.length && `方向里重复：${[...new Set(twice)].join('、')}`,
      ].filter(Boolean).join('；')}）`);
    }
  }

  const debtTable = name => {
    const found = section(name);
    if (!found) { missing(name); return []; }
    const items = [], rows = found.body.filter(line => LIST_ITEM.test(line.text)), empty = found.body.find(line => line.text.includes('（空）'));
    for (const line of rows) {
      const match = line.text.match(/^- ((?:src|mobile)\/\S+) -> ((?:src|mobile)\/\S+)$/);
      if (match) items.push(`${match[1]} -> ${match[2]}`);
      else problems.push(`${DOC}「## ${name}」第 ${line.no} 行读不出：「${line.text}」（要「- src/路径 -> src/路径」）`);
    }
    if (!rows.length && !empty) problems.push(`${DOC}「## ${name}」（第 ${found.head} 行）是空的但没明写「（空）」——分不清是还清了还是表坏了`);
    if (rows.length && empty) problems.push(`${DOC}「## ${name}」第 ${empty.no} 行的「（空）」和表项同时在——「（空）」只在表里没有任何一项时才合法`);
    return items;
  };
  const upward = debtTable('往上引'), sideways = debtTable('区间横向');
  return { layers, blocks, upward, sideways, problems };
}

function assignmentProblems(files, doc) {
  const problems = [], owner = new Map();
  for (const [block, listed] of doc.blocks) for (const file of listed) {
    if (owner.has(file)) problems.push(`${file} 归了两块（${owner.get(file)}、${block}）——一份文件只归一块`);
    else owner.set(file, block);
  }
  for (const file of files) if (!owner.has(file)) problems.push(`${file} 不在 ${DOC} 的文件归属表里——新开的文件照「改它的理由」归一块写进表`);
  for (const [file, block] of owner) if (!files.includes(file)) problems.push(`归属表里的 ${file}（${block}）不在了——文件没了就从表上划掉`);
  return problems;
}

function directionProblems(edges, doc) {
  const problems = [], owner = new Map(), place = new Map();
  for (const [block, listed] of doc.blocks) for (const file of listed) if (!owner.has(file)) owner.set(file, block);
  doc.layers.forEach((layer, depth) => layer.blocks.forEach((block, rank) => place.set(block, { depth, rank, separate: layer.separate, layer: layer.name })));
  const seen = { upward: new Set(), sideways: new Set() };
  const tables = { upward: new Set(doc.upward), sideways: new Set(doc.sideways) };
  const names = { upward: '往上引', sideways: '区间横向' };
  for (const edge of edges) {
    const from = owner.get(edge.from), to = owner.get(edge.to);
    if (!from || !to || from === to || !place.has(from) || !place.has(to)) continue;
    const a = place.get(from), b = place.get(to);
    const kind = a.depth < b.depth ? null : a.depth > b.depth ? 'upward' : a.separate ? 'sideways' : a.rank < b.rank ? null : 'upward';
    if (!kind) continue;
    const key = `${edge.from} -> ${edge.to}`;
    seen[kind].add(key);
    if (!tables[kind].has(key)) problems.push(kind === 'upward'
      ? `${edge.from}:${edge.line} 往上引 ${edge.to}（${from} 引 ${to}，${to} 在上面）——改成往下引，或者挪文件归属`
      : `${edge.from}:${edge.line} 区引区 ${edge.to}（${from} 引 ${to}）——区这一层的块互相不引，共用的东西放到件或底`);
  }
  for (const kind of ['upward', 'sideways']) for (const key of tables[kind]) {
    if (!seen[kind].has(key)) problems.push(`「## ${names[kind]}」表上的 ${key} 在代码里已经没有这条${names[kind]}了——还了就从表上划掉`);
  }
  return problems;
}

function forkPointDoc(root) {
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try { git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main']); } catch { return null; }
  const base = git(['merge-base', 'HEAD', 'refs/remotes/origin/main']);
  return { base, text: git(['ls-tree', '--name-only', base, '--', DOC]) ? git(['show', `${base}:${DOC}`]) : null };
}

function growthProblems(doc, fork) {
  if (fork.text === null) return [];
  const before = parseArchitecture(fork.text), problems = [];
  for (const [name, now, then] of [['往上引', doc.upward, before.upward], ['区间横向', doc.sideways, before.sideways]]) {
    const had = new Set(then);
    for (const key of now) if (!had.has(key)) problems.push(`「## ${name}」表上的 ${key} 是这次新加的（和 origin/main 分叉的 ${fork.base.slice(0, 8)} 上那份没有）——欠账表只许变短，新的边改成往下引或挪文件归属，不许往表里填`);
  }
  return problems;
}

async function inspect(root) {
  const doc = parseArchitecture(fs.readFileSync(path.join(root, DOC), 'utf8'));
  const files = rendererFiles(root);
  const { edges, problems } = edgesOf(root, files, await loadReaders(root));
  const fork = forkPointDoc(root);
  return { doc, files, edges, fork, problems: { doc: doc.problems, assignment: assignmentProblems(files, doc), direction: [...problems, ...directionProblems(edges, doc)], growth: fork && growthProblems(doc, fork) } };
}

const clean = (label, list) => assert.deepEqual(list, [], `${label}：\n${list.join('\n')}`);

let realTree;
const inspectRealTree = () => (realTree ??= inspect(repoRoot));

test('renderer-architecture：界面分块文档读得出、每份文件归且只归一块、方向只往下引，两张欠账表上的都是真欠账', async () => {
  const { problems, files } = await inspectRealTree();
  assert.ok(files.length > 400 && files.some(file => file.startsWith('mobile/')) && files.some(file => file.endsWith('.css')), '没读到界面文件');
  clean('界面分块', [...problems.doc, ...problems.assignment, ...problems.direction]);
});

test('renderer-architecture：两张欠账表和 origin/main 分叉点上那份比，只许变短', async t => {
  const { problems, fork } = await inspectRealTree();
  if (!fork) return t.skip('这棵树里没有 origin/main（Windows 从打包检出、浅克隆），比不了分叉点');
  clean('欠账表变长', problems.growth);
});

const miniDoc = ({ upward = ['（空）'], sideways = ['（空）'], extra = {} } = {}) => `# 界面分块

## 方向

四层从上到下：入口 > 区 > 件 > 底

- 入口：外壳 > 手机
- 区${SEPARATE}：私聊、设置
- 件：对话件
- 底：窗口数据 > 底座

## 文件归属表

### 外壳
- src/main.jsx
- src/style.css
### 手机
- mobile/MobileApp.jsx
### 私聊
- src/Chat.jsx
${extra.私聊 || ''}
### 设置
- src/Settings.jsx
### 对话件
- src/Message.jsx
### 窗口数据
- src/useCrew.js
### 底座
- src/Button.jsx
- src/theme.css
${extra.底座 || ''}
## 往上引

${upward.join('\n')}

## 区间横向

${sideways.join('\n')}
`;
const miniFiles = {
  'src/main.jsx': "import './style.css';\nimport { Chat } from './Chat.jsx';\nimport MobileApp from '../mobile/MobileApp.jsx';\n",
  'src/style.css': "/* @import './Chat.jsx'; */\n@import './theme.css';\n",
  'mobile/MobileApp.jsx': "import { Chat } from '../src/Chat.jsx';\nimport guide from '../src/guide.md?raw';\nimport { kit } from '../../../kit/x.js';\n",
  'src/Chat.jsx': "import { Message } from './Message.jsx';\n// import { Settings } from './Settings.jsx';\nconst hint = \"import('./main.jsx')\";\nexport const Chat = () => hint;\n",
  'src/Settings.jsx': "import { Button } from './Button.jsx';\nexport const Settings = () => Button;\n",
  'src/Message.jsx': "import { useCrew } from './useCrew.js';\nexport const Message = useCrew;\n",
  'src/useCrew.js': "import { Button } from './Button.jsx';\nexport const useCrew = Button;\n",
  'src/Button.jsx': "import React from 'react';\nimport { FolderOpenIcon } from '@phosphor-icons/react/dist/csr/FolderOpen';\nexport const Button = 1;\n",
  'src/theme.css': ':root { --x: 1; }\n',
  'src/guide.md': '# guide\n',
};

function writeTree(root, files, doc) {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(root, RENDERER, file);
    if (text === null) { fs.rmSync(target, { force: true }); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  if (doc === null) fs.rmSync(path.join(root, DOC), { force: true });
  else fs.writeFileSync(path.join(root, DOC), doc);
}

async function fakeTree(t, files = {}, doc = miniDoc(), main) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'renderer-architecture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=fake', '-c', 'user.email=fake@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
  git('init', '-q');
  fs.mkdirSync(path.join(root, 'desktop'));
  fs.symlinkSync(path.join(repoRoot, 'desktop', 'node_modules'), path.join(root, 'desktop', 'node_modules'));
  fs.writeFileSync(path.join(root, 'desktop', 'package.json'), '{}');
  writeTree(root, miniFiles, null);
  for (const file of [...VITE_CONFIGS, 'third-party-notices.mjs', 'third-party-vendored.txt']) {
    fs.copyFileSync(path.join(repoRoot, RENDERER, file), path.join(root, RENDERER, file));
  }
  if (main) {
    writeTree(root, main.files || {}, main.doc);
    git('add', '-A', '--', RENDERER, 'desktop/package.json'); git('commit', '-q', '--no-verify', '-m', 'main');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  }
  writeTree(root, files, doc);
  return (await inspect(root)).problems;
}

test('假树绿：同块、往下引、层里照链往下、引界面外和 .md?raw、注释和字符串里的路径都不算', async t => {
  const problems = await fakeTree(t);
  clean('文档', problems.doc); clean('归属', problems.assignment); clean('方向', problems.direction);
  const { direction } = await fakeTree(t, { 'src/theme.css': "@import 'katex/dist/katex.min.css';\n@import url(katex);\n" });
  clean('方向', direction);
});

test('假树红：往上引换几种写法都红，各报文件和行', async t => {
  const cases = [
    ['src/useCrew.js', "import { Button } from './Button.jsx';\nimport { Chat } from './Chat.jsx';\nexport const useCrew = Button;\n", 'src/useCrew.js:2 往上引 src/Chat.jsx'],
    ['src/useCrew.js', "import { Button } from './Button.jsx';\nexport const useCrew = () => import('./Message.jsx');\n", 'src/useCrew.js:2 往上引 src/Message.jsx'],
    ['src/useCrew.js', "import { Button } from './Button.jsx';\nexport { Chat } from './Chat.jsx';\nexport const useCrew = Button;\n", 'src/useCrew.js:2 往上引 src/Chat.jsx'],
    ['src/useCrew.js', "import { Button } from './Button.jsx';\nexport * from './Settings.jsx';\nexport const useCrew = Button;\n", 'src/useCrew.js:2 往上引 src/Settings.jsx'],
    ['src/Button.jsx', "\nimport './style.css';\nexport const Button = 1;\n", 'src/Button.jsx:2 往上引 src/style.css'],
    ['src/theme.css', ":root { --x: 1; }\n@import url('./style.css');\n", 'src/theme.css:2 往上引 src/style.css'],
    ['src/theme.css', '@import "./style.css" screen;\n', 'src/theme.css:1 往上引 src/style.css'],
    ['src/Message.jsx', "import { useCrew } from './useCrew.js';\nimport MobileApp from '../mobile/MobileApp.jsx';\nexport const Message = useCrew;\n", 'src/Message.jsx:2 往上引 mobile/MobileApp.jsx'],
    ['src/useCrew.js', "import { Button } from './Button.jsx';\nexport const useCrew = () => import(`./Message.jsx`);\n", 'src/useCrew.js:2 往上引 src/Message.jsx'],
    ['src/Message.jsx', "import { useCrew } from './useCrew';\nimport MobileApp from '../mobile/MobileApp';\nexport const Message = useCrew;\n", 'src/Message.jsx:2 往上引 mobile/MobileApp.jsx'],
    ['src/useCrew.js', "import { Button } from './Button';\nexport { Chat } from './Chat';\nexport const useCrew = Button;\n", 'src/useCrew.js:2 往上引 src/Chat.jsx'],
    ['src/useCrew.js', "import { Button } from './Button.jsx';\nexport const useCrew = () => import('./Message');\n", 'src/useCrew.js:2 往上引 src/Message.jsx'],
    ['src/theme.css', "@import './style';\n", 'src/theme.css:1 往上引 src/style.css'],
    ['src/Message.jsx', "import { useCrew } from './useCrew.js';\nimport MobileApp from '/mobile/MobileApp.jsx';\nexport const Message = useCrew;\n", 'src/Message.jsx:2 往上引 mobile/MobileApp.jsx'],
    ['src/Message.jsx', "import { useCrew } from './useCrew.js';\nimport MobileApp from '/mobile/MobileApp';\nexport const Message = useCrew;\n", 'src/Message.jsx:2 往上引 mobile/MobileApp.jsx'],
    ['src/Message.jsx', "import { useCrew } from './useCrew.js';\nimport MobileApp from '/MobileApp';\nexport const Message = useCrew;\n", 'src/Message.jsx:2 往上引 mobile/MobileApp.jsx'],
    ['src/Message.jsx', "import { useCrew } from './useCrew.js';\nimport MobileApp from '../mobile/MobileApp.jsx?raw';\nexport const Message = useCrew;\n", 'src/Message.jsx:2 往上引 mobile/MobileApp.jsx'],
    ['src/useCrew.js', "import { Button } from '/src/Button';\nexport const useCrew = () => import('/src/Message.jsx');\n", 'src/useCrew.js:2 往上引 src/Message.jsx'],
    ['src/theme.css', "@import '/src/style.css';\n", 'src/theme.css:1 往上引 src/style.css'],
    ['src/theme.css', "@import 'style.css';\n", 'src/theme.css:1 往上引 src/style.css'],
    ['src/theme.css', ":root { --x: 1; }\n@import url(style.css);\n", 'src/theme.css:2 往上引 src/style.css'],
    ['src/theme.css', "@import url('style');\n", 'src/theme.css:1 往上引 src/style.css'],
  ];
  for (const [file, text, expected] of cases) {
    const { direction } = await fakeTree(t, { [file]: text });
    assert.equal(direction.length, 1, `${file} 那种写法应只报一条：\n${direction.join('\n')}`);
    assert.ok(direction[0].startsWith(expected), `应报「${expected}…」，实际：${direction[0]}`);
  }
  let { direction } = await fakeTree(t, { 'src/main.jsx': "import './style.css';\n", 'mobile/MobileApp.jsx': "import App from '../src/main.jsx';\n" });
  assert.ok(direction[0].startsWith('mobile/MobileApp.jsx:1 往上引 src/main.jsx'), direction.join('\n'));
  ({ direction } = await fakeTree(t, { 'src/parts/index.js': 'export const part = 1;\n', 'src/useCrew.js': "import { Button } from './Button.jsx';\nimport { part } from './parts';\nexport const useCrew = Button;\n" },
    miniDoc({ extra: { 私聊: '- src/parts/index.js' } })));
  assert.deepEqual(direction.map(line => line.split('（')[0]), ['src/useCrew.js:2 往上引 src/parts/index.js']);
  ({ direction } = await fakeTree(t, { 'src/parts/index.js': 'export const part = 1;\n', 'src/useCrew.js': "import { Button } from './Button.jsx';\nimport { part } from '/src/parts';\nexport const useCrew = Button;\n" },
    miniDoc({ extra: { 私聊: '- src/parts/index.js' } })));
  assert.deepEqual(direction.map(line => line.split('（')[0]), ['src/useCrew.js:2 往上引 src/parts/index.js']);
});

test('假树红：区引区一条新的就红；件、底同一层里逆着链引也红', async t => {
  let { direction } = await fakeTree(t, { 'src/Chat.jsx': "import { Settings } from './Settings.jsx';\nexport const Chat = Settings;\n" });
  assert.deepEqual(direction.map(line => line.split('（')[0]), ['src/Chat.jsx:1 区引区 src/Settings.jsx']);
  ({ direction } = await fakeTree(t, { 'src/Settings.jsx': "import { Chat } from './Chat.jsx';\nexport const Settings = Chat;\n" }));
  assert.deepEqual(direction.map(line => line.split('（')[0]), ['src/Settings.jsx:1 区引区 src/Chat.jsx']);
  ({ direction } = await fakeTree(t, { 'src/Button.jsx': "import { useCrew } from './useCrew.js';\nexport const Button = useCrew;\n" }));
  assert.deepEqual(direction.map(line => line.split('（')[0]), ['src/Button.jsx:1 往上引 src/useCrew.js']);
});

test('假树：欠账表上登记了的放行；表上虚挂一条、记错了表都红', async t => {
  const upward = "import { Button } from './Button.jsx';\nimport { Chat } from './Chat.jsx';\nexport const useCrew = Button;\n";
  const sideways = "import { Settings } from './Settings.jsx';\nexport const Chat = Settings;\n";
  let { direction, doc } = await fakeTree(t, { 'src/useCrew.js': upward, 'src/Chat.jsx': sideways },
    miniDoc({ upward: ['- src/useCrew.js -> src/Chat.jsx'], sideways: ['- src/Chat.jsx -> src/Settings.jsx'] }));
  clean('登记了的', [...direction, ...doc]);
  ({ direction } = await fakeTree(t, {}, miniDoc({ upward: ['- src/useCrew.js -> src/Chat.jsx'], sideways: ['- src/Chat.jsx -> src/Settings.jsx'] })));
  assert.deepEqual(direction.map(line => line.split('——')[0]), [
    '「## 往上引」表上的 src/useCrew.js -> src/Chat.jsx 在代码里已经没有这条往上引了',
    '「## 区间横向」表上的 src/Chat.jsx -> src/Settings.jsx 在代码里已经没有这条区间横向了',
  ]);
  ({ direction } = await fakeTree(t, { 'src/Chat.jsx': sideways }, miniDoc({ upward: ['- src/Chat.jsx -> src/Settings.jsx'] })));
  assert.equal(direction.length, 2, direction.join('\n'));
  assert.ok(direction[0].startsWith('src/Chat.jsx:1 区引区') && direction[1].startsWith('「## 往上引」表上的 src/Chat.jsx -> src/Settings.jsx'), direction.join('\n'));
});

test('假树：两张欠账表和 origin/main 分叉点那份比，同一改动往表里填的红；变短、立表放行；没有 origin/main 不比', async t => {
  const upward = "import { Button } from './Button.jsx';\nimport { Chat } from './Chat.jsx';\nexport const useCrew = Button;\n";
  const sideways = "import { Settings } from './Settings.jsx';\nexport const Chat = Settings;\n";
  const filled = miniDoc({ upward: ['- src/useCrew.js -> src/Chat.jsx'], sideways: ['- src/Chat.jsx -> src/Settings.jsx'] });
  let { direction, growth } = await fakeTree(t, { 'src/useCrew.js': upward, 'src/Chat.jsx': sideways }, filled, { doc: miniDoc() });
  clean('方向（表上登记了）', direction);
  assert.deepEqual(growth.map(line => line.split('（')[0]), ['「## 往上引」表上的 src/useCrew.js -> src/Chat.jsx 是这次新加的', '「## 区间横向」表上的 src/Chat.jsx -> src/Settings.jsx 是这次新加的']);
  ({ growth } = await fakeTree(t, { 'src/Chat.jsx': sideways }, miniDoc({ upward: ['- src/useCrew.js -> src/Chat.jsx', '- src/Chat.jsx -> src/Settings.jsx'] }), { files: { 'src/useCrew.js': upward }, doc: miniDoc({ upward: ['- src/useCrew.js -> src/Chat.jsx'] }) }));
  assert.deepEqual(growth.map(line => line.split('（')[0]), ['「## 往上引」表上的 src/Chat.jsx -> src/Settings.jsx 是这次新加的']);
  ({ direction, growth } = await fakeTree(t, { 'src/useCrew.js': upward, 'src/Chat.jsx': miniFiles['src/Chat.jsx'] }, miniDoc({ upward: ['- src/useCrew.js -> src/Chat.jsx'] }), { files: { 'src/useCrew.js': upward, 'src/Chat.jsx': sideways }, doc: filled }));
  clean('变短了', [...direction, ...growth]);
  ({ direction, growth } = await fakeTree(t, { 'src/useCrew.js': upward, 'src/Chat.jsx': sideways }, filled, { doc: null }));
  clean('分叉点上还没有这份文档（立表）', [...direction, ...growth]);
  ({ growth } = await fakeTree(t, { 'src/useCrew.js': upward, 'src/Chat.jsx': sideways }, filled));
  assert.equal(growth, null);
});

test('假树红：文件不在表里、表里的文件不在了、一份归两块，各报各的', async t => {
  const { assignment } = await fakeTree(t, { 'src/New.jsx': 'export const New = 1;\n', 'src/Button.jsx': null },
    miniDoc({ extra: { 私聊: '- src/Message.jsx' } }));
  assert.deepEqual(assignment.map(line => line.split('——')[0]), [
    'src/Message.jsx 归了两块（私聊、对话件）',
    'src/New.jsx 不在 desktop/renderer/ARCHITECTURE.md 的文件归属表里',
    '归属表里的 src/Button.jsx（底座）不在了',
  ]);
});

test('假树红：认不出引了谁、引到不存在的界面文件、解析不了，都当场红', async t => {
  const { direction } = await fakeTree(t, {
    'src/Button.jsx': "const name = 'x';\nexport const load = () => import(`./${name}.jsx`);\nexport const Button = 1;\n",
    'src/Settings.jsx': "import { Button } from './Button.jsx';\nimport { Gone } from './Gone.jsx';\nexport const Settings = Button;\n",
    'src/Message.jsx': 'export const Message = <div>;\n',
    'src/useCrew.js': "import { Button } from './Button.jsx';\nimport thing from 'virtual:thing';\nimport { Gone } from '/src/Gone';\nexport const useCrew = Button;\n",
    'src/theme.css': "@import 'gone.css';\n",
  });
  assert.equal(direction.length, 6, direction.join('\n'));
  assert.ok(direction.some(line => line.startsWith('src/theme.css:1 引的 gone.css 在界面里找不到（试过 src/gone.css，也不是装着的包）')), direction.join('\n'));
  assert.ok(direction.some(line => line.startsWith('src/useCrew.js:2 引的 virtual:thing 不是包名也不是路径')), direction.join('\n'));
  assert.ok(direction.some(line => line.startsWith('src/useCrew.js:3 引的 /src/Gone 在界面里找不到')), direction.join('\n'));
  assert.ok(direction.some(line => line.startsWith('src/Button.jsx:2 引的路径不是写死的字符串')), direction.join('\n'));
  assert.ok(direction.some(line => line.startsWith('src/Settings.jsx:2 引的 ./Gone.jsx 在界面里找不到')), direction.join('\n'));
  assert.ok(direction.some(line => line.startsWith('src/Message.jsx 解析不了')), direction.join('\n'));
});

test('假树红：文档读不出——缺段、层读不出、块标题读不出、方向和归属表的块对不上、坏表项、空表没写（空）', async t => {
  const broken = async doc => (await fakeTree(t, {}, doc)).doc;
  assert.ok((await broken(miniDoc().replace('## 方向', '## 方 向'))).some(line => line.includes('缺「## 方向」段')));
  assert.ok((await broken(miniDoc().replace('四层从上到下：入口 > 区 > 件 > 底', '四层从上到下：'))).some(line => /「## 方向」第 5 行读不出层的先后/.test(line)));
  assert.ok((await broken(miniDoc().replace('- 件：对话件', '- 件 对话件'))).some(line => /「## 方向」第 9 行读不出/.test(line)));
  const heading = await broken(miniDoc().replace('### 对话件', '### 对话件（4 份）'));
  assert.ok(heading.some(line => /「## 文件归属表」第 \d+ 行读不出块标题/.test(line)), heading.join('\n'));
  assert.ok(heading.some(line => line.includes('不在任何读得出的「### 块」下面')), heading.join('\n'));
  assert.ok((await broken(miniDoc().replace('- 区（互相不引）：私聊、设置', '- 区（互相不引）：私聊、设置、浏览区'))).some(line => line.includes('方向里多出归属表没有的：浏览区')));
  assert.ok((await broken(miniDoc().replace('- 底：窗口数据 > 底座', '- 底：窗口数据'))).some(line => line.includes('方向里缺：底座')));
  assert.ok((await broken(miniDoc().replace('- 入口：外壳 > 手机', '- 入口：外壳 > 手机 > 外壳'))).some(line => line.includes('方向里重复：外壳')));
  assert.ok((await broken(miniDoc({ upward: ['- src/useCrew.js => src/Chat.jsx'] }))).some(line => /「## 往上引」第 \d+ 行读不出/.test(line)));
  assert.ok((await broken(miniDoc({ sideways: [''] }))).some(line => line.includes('「## 区间横向」') && line.includes('没明写「（空）」')));
  assert.ok((await broken(miniDoc({ upward: ['（空）', '- src/useCrew.js -> src/Chat.jsx'] }))).some(line => line.includes('和表项同时在')));
  assert.ok((await broken(miniDoc().replace('- src/Chat.jsx\n', '- desktop/renderer/src/Chat.jsx\n'))).some(line => /「## 文件归属表」第 \d+ 行读不出/.test(line)));
});
