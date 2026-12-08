const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { loadParser, productFiles } = require('./code-length');
const { assertLedgerShrinks, countEntries } = require('./ledger-fork-point');

const root = path.join(__dirname, '..');
const ledger = 'test/fixtures/atomic-write-legacy.tsv';
const shared = 'src/lib/atomic-file.js';
const owner = '动到这处写盘的单换';
const hint = '写数据文件走 src/lib/atomic-file.js 的 atomicWrite；追加日志用 appendFileSync';
const SYNC = new Set(['writeFileSync', 'copyFileSync', 'writeSync']);
const ASYNC = new Set(['writeFile', 'copyFile', 'write']);
const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises']);
const scanned = /^(?:src|bin)\//;
let parseAst;

test.before(async () => {
  parseAst = await loadParser(root);
});

const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

function readLedger(load = read) {
  try {
    const rows = new Map(), text = load(ledger).replaceAll('\r\n', '\n').replace(/\n$/, '');
    for (const [i, row] of (text ? text.split('\n') : []).entries()) {
      const [file, item, count, assignee, ...extra] = row.split('\t'), key = `${file}\t${item}`;
      if (!scanned.test(file) || file === shared || !(SYNC.has(item) || ASYNC.has(item)) ||
          !/^[1-9]\d*$/.test(count) || !Number.isSafeInteger(Number(count)) || assignee !== owner || extra.length || rows.has(key)) {
        throw Error(`第 ${i + 1} 行不是有效的唯一旧账`);
      }
      rows.set(key, Number(count));
    }
    return rows;
  } catch (error) { throw Error(`${ledger} 旧账读坏：${error.message}`, { cause: error }); }
}

const NO = () => false;
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const BLOCKS = new Set(['BlockStatement', 'StaticBlock', 'SwitchStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'CatchClause', 'ClassExpression', 'ClassDeclaration']);
const FS_IMPORTS = new Set(['default', 'promises']);

const nameOf = (node, computed) => computed
  ? node?.type === 'Literal' && typeof node.value === 'string' ? node.value : null
  : node?.type === 'Identifier' ? node.name : node?.type === 'Literal' ? String(node.value) : null;

const once = (decide) => {
  let fromFs;
  return () => fromFs ?? (fromFs = false, fromFs = decide());
};

function isFs(node, scope) {
  if (node?.type === 'Identifier') {
    for (let at = scope; at; at = at.parent) if (at.names.has(node.name)) return at.names.get(node.name)();
    return false;
  }
  if (node?.type === 'CallExpression') return node.callee.type === 'Identifier' && node.callee.name === 'require' &&
    node.arguments[0]?.type === 'Literal' && FS_MODULES.has(node.arguments[0].value);
  if (node?.type === 'MemberExpression') return nameOf(node.property, node.computed) === 'promises' && isFs(node.object, scope);
  return false;
}

function declare(target, pattern, fromFs, scope) {
  if (pattern?.type === 'Identifier') target.names.set(pattern.name, once(fromFs));
  if (pattern?.type === 'AssignmentPattern') declare(target, pattern.left, () => fromFs() || isFs(pattern.right, scope), scope);
  if (pattern?.type === 'RestElement') declare(target, pattern.argument, NO, scope);
  if (pattern?.type === 'ArrayPattern') for (const item of pattern.elements) declare(target, item, NO, scope);
  if (pattern?.type === 'ObjectPattern') for (const prop of pattern.properties) {
    if (prop.type === 'RestElement') declare(target, prop.argument, NO, scope);
    else declare(target, prop.value, () => nameOf(prop.key, prop.computed) === 'promises' && fromFs(), scope);
  }
}

function scopes(ast) {
  const visits = [];
  const visit = (node, scope, functionScope) => {
    if (!node || typeof node.type !== 'string') return;
    if (['FunctionDeclaration', 'ClassDeclaration'].includes(node.type)) declare(scope, node.id, NO, scope);
    if (FUNCTIONS.has(node.type)) {
      scope = functionScope = { names: new Map(), parent: scope };
      if (node.type === 'FunctionExpression') declare(scope, node.id, NO, scope);
      for (const param of node.params) declare(scope, param, NO, scope);
    } else if (BLOCKS.has(node.type)) scope = { names: new Map(), parent: scope };
    const here = scope;
    if (node.type === 'CatchClause') declare(here, node.param, NO, here);
    if (node.type === 'VariableDeclaration') for (const decl of node.declarations) {
      declare(node.kind === 'var' ? functionScope : here, decl.id, () => isFs(decl.init, here), here);
    }
    if (node.type === 'ImportDeclaration') for (const spec of node.specifiers) {
      const fromFs = FS_MODULES.has(node.source.value) && (spec.type !== 'ImportSpecifier' || FS_IMPORTS.has(nameOf(spec.imported, false)));
      declare(here, spec.local, () => fromFs, here);
    }
    visits.push({ node, scope: here });
    for (const [key, value] of Object.entries(node)) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      if (Array.isArray(value)) for (const item of value) visit(item, here, functionScope);
      else visit(value, here, functionScope);
    }
  };
  const top = { names: new Map() };
  visit(ast, top, top);
  return visits;
}

function scan(code, file) {
  let ast;
  try {
    ast = parseAst(code, { jsx: true, allowReturnOutsideFunction: true });
  } catch (error) { throw Error(`${file}：写盘门扫描读坏：${error.message}`, { cause: error }); }
  const visits = scopes(ast);

  const found = [];
  const hit = (name, fromFs, at) => {
    if (SYNC.has(name) || (fromFs && ASYNC.has(name))) found.push({ item: name, at });
  };
  const patternHits = (pattern, fromFs, seen) => {
    if (pattern?.type === 'AssignmentPattern') return patternHits(pattern.left, fromFs, seen);
    if (pattern?.type !== 'ObjectPattern') return;
    seen.add(pattern);
    for (const prop of pattern.properties) {
      if (prop.type !== 'Property') continue;
      const key = nameOf(prop.key, prop.computed);
      hit(key, fromFs, prop.start);
      patternHits(prop.value, fromFs && key === 'promises', seen);
    }
  };
  const seen = new Set();
  for (const { node, scope } of visits) {
    if (node.type === 'VariableDeclarator') patternHits(node.id, isFs(node.init, scope), seen);
    if (node.type === 'AssignmentExpression') patternHits(node.left, isFs(node.right, scope), seen);
  }
  for (const { node, scope } of visits) {
    if (node.type === 'ObjectPattern' && !seen.has(node)) patternHits(node, false, seen);
    if (node.type === 'MemberExpression') hit(nameOf(node.property, node.computed), isFs(node.object, scope), node.property.start);
    if (node.type === 'ImportDeclaration') for (const spec of node.specifiers) {
      if (spec.type === 'ImportSpecifier') hit(nameOf(spec.imported, false), FS_MODULES.has(node.source.value), spec.start);
    }
  }
  const lineOf = (offset) => code.slice(0, offset).split('\n').length;
  return found.map(({ item, at }) => ({ item, line: lineOf(at) })).sort((a, b) => a.line - b.line);
}

function collect(files = productFiles(root).filter((file) => scanned.test(file) && file !== shared), load = read) {
  const actual = new Map();
  for (const file of files) for (const { item, line } of scan(load(file), file)) {
    const key = `${file}\t${item}`;
    if (!actual.has(key)) actual.set(key, []);
    actual.get(key).push(line);
  }
  return actual;
}

function compare(actual, allowed) {
  const issues = [];
  for (const key of new Set([...actual.keys(), ...allowed.keys()])) {
    const [file, item] = key.split('\t'), lines = actual.get(key) ?? [], count = allowed.get(key) ?? 0;
    if (lines.length > count) issues.push(`${file}:${lines.join(',')} ${item}（实际 ${lines.length} / 旧账 ${count}）；${hint}`);
    if (lines.length < count) issues.push(`${file} ${item} 的旧账已减少（实际 ${lines.length} / 旧账 ${count}）；请同步删减旧账`);
  }
  return issues;
}

test('后台写盘不新增手抄的覆盖和临时文件，已经换掉的也从旧账删掉', () => {
  const allowed = readLedger();
  const issues = compare(collect(), allowed);
  assert.equal(issues.join('\n'), '');
});

test('写盘旧账只许减：行数和总次数不超过合并基点', t => {
  assertLedgerShrinks(t, root, ledger, text => countEntries(readLedger(() => text)));
});

test('该红的写法：调用、取别名、解构、方括号、按句柄写、fs 来的异步写、命名导入、内层函数和参数默认值、块里同名只遮块里', () => {
  const source = [
    `const fs = require('node:fs');`,
    `fs.writeFileSync(f);`,
    `fileSystem.copyFileSync(a, b);`,
    `const w = fs.writeFileSync;`,
    `const { copyFileSync } = require('node:fs');`,
    `fs['writeFileSync'](f);`,
    `require('fs').promises.writeFile(f);`,
    `const fsp = require('node:fs/promises'); fsp.copyFile(a, b);`,
    `const { promises: { writeFile } } = require('fs');`,
    `function inject({ writeFileSync = fs.writeFileSync } = {}) {}`,
    `const fd = fs.openSync(temp, 'wx'); fs.writeSync(fd, data);`,
    `fs.write(fd, data, done);`,
    `import { promises } from 'node:fs'; promises.writeFile(f);`,
    `import { promises as ps, default as nodeFs } from 'fs'; ps.copyFile(a, b); nodeFs.write(fd, data, done);`,
    `function keep(file) { fs.writeFile(file); }`,
    `function injected(files = require('fs/promises')) { files.copyFile(a, b); }`,
    `{ const fs = docs; } fs.copyFile(a, b);`,
  ].join('\n');
  assert.deepEqual(compare(collect(['src/x.js'], () => source), new Map()), [
    `src/x.js:2,4,6,10,10 writeFileSync（实际 5 / 旧账 0）；${hint}`,
    `src/x.js:3,5 copyFileSync（实际 2 / 旧账 0）；${hint}`,
    `src/x.js:7,9,13,15 writeFile（实际 4 / 旧账 0）；${hint}`,
    `src/x.js:8,14,16,17 copyFile（实际 4 / 旧账 0）；${hint}`,
    `src/x.js:11 writeSync（实际 1 / 旧账 0）；${hint}`,
    `src/x.js:12,14 write（实际 2 / 旧账 0）；${hint}`,
  ]);
});

test('该绿的写法：追加日志、挪文件、注释和字符串、不是 fs 来的 writeFile、内层同名变量遮住 fs', () => {
  const source = [
    `const fs = require('node:fs');`,
    `fs.appendFileSync(f, line);`,
    `fs.renameSync(broken, broken + '.bad');`,
    `const fsp = require('node:fs/promises'); fsp.rename(a, b);`,
    `// fs.writeFileSync(f) 不要这样写`,
    `const tip = 'writeFileSync';`,
    'const doc = `fs.renameSync(a, b)`;',
    `store.rename(x);`,
    `docs.writeFile(x);`,
    `manager.rename(id, cfg);`,
    `process.stdout.write(line);`,
    `stream.write(chunk);`,
    `function save(fs) { fs.writeFile(x); }`,
    `{ const fs = docs; fs.copyFile(a, b); }`,
    `function later() { fs.write(x); if (x) { var fs = docs; } }`,
  ].join('\n');
  assert.deepEqual(compare(collect(['src/x.js'], () => source), new Map()), []);
  assert.equal(collect().has(`${shared}\twriteFileSync`), false);
});

test('写盘次数和旧账一致才过，删掉调用仍须删减旧账', () => {
  const file = 'src/lib/x.js';
  const raised = readLedger(() => `${file}\twriteFileSync\t2\t${owner}`);
  assert.deepEqual(compare(collect([file], () => 'fs.writeFileSync(a); fs.writeFileSync(b);'), raised), []);
  assert.deepEqual(compare(new Map(), raised), [`${file} writeFileSync 的旧账已减少（实际 0 / 旧账 2）；请同步删减旧账`]);
});

test('读不到旧账、旧账列坏、或源码扫不出时直接红', () => {
  assert.throws(() => readLedger(() => { throw Error('ENOENT'); }), /旧账读坏.*ENOENT/);
  for (const row of [
    `src/x.js\twriteFileSync\t1\t别的人`,
    `src/x.js\tappendFileSync\t1\t${owner}`,
    `src/x.js\trenameSync\t1\t${owner}`,
    `desktop/x.js\twriteFileSync\t1\t${owner}`,
    `${shared}\twriteFileSync\t1\t${owner}`,
    `src/x.js\twriteFileSync\t0\t${owner}`,
    `src/x.js\twriteFileSync\t1\t${owner}\t多一列`,
    `src/x.js\twriteFileSync\t1\t${owner}\nsrc/x.js\twriteFileSync\t2\t${owner}`,
  ]) assert.throws(() => readLedger(() => row), /旧账读坏.*第 \d 行/);
  assert.throws(() => collect(['src/broken.js'], () => 'fs.writeFileSync('), /src\/broken\.js：写盘门扫描读坏/);
});
