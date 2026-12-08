const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, readdirSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { loadParser } = require('./code-length');
const { readForkFile } = require('./ledger-fork-point');
const { temporaryRoot } = require('./server-cli-fixture.cjs');

const repo = path.join(__dirname, '..'), root = path.join(repo, 'desktop/renderer');
const limit = 0;
const forwarding = new Set(['Button', 'IconButton', 'CloseButton']);
let parseAst;
test.before(async () => { parseAst = await loadParser(repo); });

function* sources(dir) {
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) yield* sources(file);
    else if (/\.(?:[cm]?js|jsx)$/.test(file)) yield file;
  }
}

function* nodes(node) {
  if (!node?.type) return;
  yield node;
  for (const child of Object.values(node)) for (const item of [child].flat()) yield* nodes(item);
}

const literal = node => node?.type === 'Literal' ? node.value
  : node?.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked
  : undefined;
const keyName = node => node?.type === 'Identifier' ? node.name : literal(node);
const tagName = node => node.name.type === 'JSXIdentifier' ? node.name.name : undefined;
const hoverElement = tag => tag && ((/^[a-z]/.test(tag) && tag !== 'iframe') || forwarding.has(tag));

function* titles(opening) {
  for (const attribute of opening.attributes) {
    if (attribute.type === 'JSXAttribute' && attribute.name.name === 'title') yield attribute;
    if (attribute.type === 'JSXSpreadAttribute' && attribute.argument.type === 'ObjectExpression') {
      for (const property of attribute.argument.properties) if (property.type === 'Property' && keyName(property.key) === 'title') yield property;
    }
  }
}

function nativeTitles(file, source) {
  const found = [];
  for (const node of nodes(parseAst(source, { jsx: true }))) {
    if (node.type === 'JSXOpeningElement' && hoverElement(tagName(node))) found.push(...titles(node));
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && keyName(node.callee.property) === 'setAttribute' && literal(node.arguments[0]) === 'title') found.push(node);
  }
  return found.map(node => `${file}:${source.slice(0, node.start).split('\n').length}`);
}

const everyTitle = () => ['src', 'mobile'].flatMap(dir => [...sources(dir)]).flatMap(file => nativeTitles(file, readFileSync(path.join(root, file), 'utf8')));

test('native title tooltips in the renderer only go down: new hover text uses Tooltip', () => {
  const found = everyTitle();
  assert.ok(found.length <= limit, `原生 title 有 ${found.length} 处，比上限 ${limit} 多：悬停说明用 src/Tooltip.jsx，不写 title\n${found.join('\n')}`);
  assert.equal(found.length, limit, `原生 title 降到 ${found.length} 处了：把本文件的 limit 从 ${limit} 改成 ${found.length}`);
});

test('the gate counts title on native tags, on the shared controls that pass it to a native button, in object spreads and through setAttribute', () => {
  for (const source of [
    'const a = <span title="全名">x</span>;',
    'const a = <button\n  className="x"\n  title={name}>x</button>;',
    'const a = <IconButton aria-label="设置" title="设置" />;',
    'const a = <CloseButton aria-label="关掉" title="关掉标签" />;',
    'const a = <Button title={label}>x</Button>;',
    'const a = <div {...{ title: name }} />;',
    "const a = <div {...{ 'title': name }} />;",
    'const a = cond && <img alt="" title={name} />;',
    'const a = items.map(item => <li key={item} title={item}>{item}</li>);',
    "node.setAttribute('title', path);",
    'node.setAttribute("title", path);',
  ]) assert.equal(nativeTitles('x.jsx', source).length, 1, source);
  assert.deepEqual(nativeTitles('x.jsx', 'const a = <><span title="a" /><b title="b" /></>;'), ['x.jsx:1', 'x.jsx:1']);
});

test('the gate leaves alone component headings, iframe names, other attributes, menu entry and data titles, strings, comments and document titles', () => {
  for (const source of [
    'const a = <Dialog title="新建工作区" titleId="t" />;',
    'const a = <ConfirmDialog title="归档？" />;',
    'const a = <iframe title="预览" src={url} />;',
    'const a = <span data-title="x" aria-label="x" />;',
    'const a = <div {...props} />;',
    "const a = '<span title=\"x\">';",
    '// <span title="x" />\nconst a = null;',
    "document.title = '浏览区';",
    "node.setAttribute('aria-label', name);",
    "const note = { title: '提醒', body: text, tag: id };",
    "const group = { field: 'triggers', title: '触发词' };",
    "const item = { label: '归档', title: '等这只鼠忙完再归档' };",
  ]) assert.deepEqual(nativeTitles('x.jsx', source), [], source);
});

const gateFile = path.relative(repo, __filename).split(path.sep).join('/');
const limitIn = source => Number(source.match(/^const limit = (\d+);$/m)[1]);

function raisedLimit(tree) {
  const fork = readForkFile(tree, gateFile);
  if (fork.skip) return fork;
  const now = limitIn(readFileSync(path.join(tree, gateFile), 'utf8'));
  return { base: fork.base, before: limitIn(fork.text), now };
}

test('the native title limit is never raised above the one at the fork point with origin/main', t => {
  const fork = raisedLimit(repo);
  if (fork.skip) return t.skip(fork.skip);
  assert.ok(fork.now <= fork.before, `原生 title 上限从分叉点 ${fork.base.slice(0, 8)} 的 ${fork.before} 改成了 ${fork.now}：上限只许降，悬停说明用 src/Tooltip.jsx`);
});

test('fork-point comparison catches a raised limit, passes an equal or lower one, a new gate file, and a tree without origin/main', t => {
  const { root: tree } = temporaryRoot(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: tree, stdio: 'ignore' });
  const write = value => writeFileSync(path.join(tree, gateFile), `const limit = ${value};\n`);
  git('init', '-q'); mkdirSync(path.join(tree, 'test')); writeFileSync(path.join(tree, 'README'), 'x');
  git('add', '.'); git('commit', '-qm', 'base'); git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  write(80);
  assert.match(raisedLimit(tree).skip, /合并基点.*还没有这份账本/);
  git('add', '.'); git('commit', '-qm', 'gate'); git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  for (const [value, raised] of [[81, true], [80, false], [79, false]]) {
    write(value);
    const fork = raisedLimit(tree);
    assert.equal(fork.before, 80); assert.equal(fork.now > fork.before, raised, String(value));
  }
  git('update-ref', '-d', 'refs/remotes/origin/main');
  assert.match(raisedLimit(tree).skip, /没有 origin\/main/);
});
