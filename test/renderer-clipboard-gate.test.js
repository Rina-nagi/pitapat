const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const { createRequire, SourceMap } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { loadParser } = require('./code-length');

const repo = path.join(__dirname, '..');
const root = path.join(repo, 'desktop/renderer');
const shared = 'src/copyText.js';
const fromDesktop = createRequire(path.join(root, '..', 'package.json'));
const sourceFile = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const typescript = /\.(?:[cm]?ts|tsx)$/;
const functionScopes = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'StaticBlock']);
const blockScopes = new Set(['BlockStatement', 'SwitchStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'CatchClause', 'ClassExpression', 'ClassDeclaration']);
let parseAst;

test.before(async () => { parseAst = await loadParser(repo); });

const read = file => new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path.join(root, file)));

function* sources(dir) {
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) yield* sources(file);
    else if (sourceFile.test(file)) yield file;
  }
}

function* bindings(node) {
  if (!node) return;
  if (node.type === 'Identifier') yield node.name;
  if (node.type === 'RestElement') yield* bindings(node.argument);
  if (node.type === 'AssignmentPattern') yield* bindings(node.left);
  if (node.type === 'ArrayPattern') for (const item of node.elements) yield* bindings(item);
  if (node.type === 'ObjectPattern') for (const item of node.properties) yield* bindings(item.value ?? item.argument);
}

function* visit(node, scope = { keys: new Map(), varBoundary: true }, parent) {
  if (!node?.type) return;
  if (['FunctionDeclaration', 'ClassDeclaration'].includes(node.type) && node.id) scope.keys.set(node.id.name, null);
  const varBoundary = functionScopes.has(node.type);
  if (varBoundary || blockScopes.has(node.type)) scope = { keys: new Map(), parent: scope, varBoundary };
  if (node.id && ['FunctionExpression', 'ClassExpression', 'ClassDeclaration'].includes(node.type)) scope.keys.set(node.id.name, null);
  for (const binding of [...(node.params ?? []), node.param]) for (const name of bindings(binding)) scope.keys.set(name, null);
  if (node.type === 'ImportDeclaration') for (const item of node.specifiers) scope.keys.set(item.local.name, null);
  if (node.type === 'VariableDeclarator') {
    let owner = scope;
    if (parent.kind === 'var') while (!owner.varBoundary) owner = owner.parent;
    const init = node.id.type === 'Identifier' && ['const', 'let'].includes(parent.kind) ? node.init : null;
    for (const name of bindings(node.id)) owner.keys.set(name, { init, mutable: parent.kind === 'let' });
  }
  yield { node, scope, parent };
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) for (const item of child) yield* visit(item, scope, node);
    else yield* visit(child, scope, node);
  }
}

function bindingScope(scope, name) {
  while (scope && !scope.keys.has(name)) scope = scope.parent;
  return scope;
}

function discardReassignedInitializers(entries) {
  for (const { node, scope } of entries) {
    const target = node.type === 'UpdateExpression' ? node.argument
      : ['AssignmentExpression', 'ForInStatement', 'ForOfStatement'].includes(node.type) ? node.left : null;
    for (const name of bindings(target)) {
      const binding = bindingScope(scope, name)?.keys.get(name);
      if (binding?.mutable) binding.init = null;
    }
  }
}

function constant(node, scope, seen = new Set()) {
  if (!node || seen.has(node)) return;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  const next = new Set([...seen, node]);
  const value = child => constant(child, scope, next);
  if (node.type === 'Identifier') {
    const owner = bindingScope(scope, node.name);
    return constant(owner?.keys.get(node.name)?.init, owner, next);
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = value(node.left), right = value(node.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
  if (node.type === 'TemplateLiteral') {
    const pieces = node.expressions.map(value);
    if (pieces.every(piece => piece !== undefined)) return node.quasis.map((part, i) => part.value.cooked + (pieces[i] ?? '')).join('');
  }
}

function parse(file, source) {
  let code = source, map;
  if (typescript.test(file)) {
    const transformed = fromDesktop('esbuild').transformSync(source, { loader: file.endsWith('.tsx') ? 'tsx' : 'ts', jsx: 'preserve', sourcemap: 'external', sourcefile: file });
    code = transformed.code;
    map = new SourceMap(JSON.parse(transformed.map));
  }
  const ast = parseAst(code, { jsx: true });
  const lineOf = offset => {
    const before = code.slice(0, offset).split('\n'), line = before.length - 1;
    return 1 + (map?.findEntry(line, before.at(-1).length).originalLine ?? line);
  };
  return { ast, lineOf };
}

function issuesIn(file, load = read) {
  try {
    const { ast, lineOf } = parse(file, load(file));
    const entries = [...visit(ast)];
    discardReassignedInitializers(entries);
    const lines = new Set();
    for (const { node, parent, scope } of entries) {
      const key = node.type === 'MemberExpression' ? node.property
        : node.type === 'Property' && parent.type === 'ObjectPattern' ? node.key : null;
      if (key && (node.computed ? constant(key, scope) : key.name ?? key.value) === 'writeText') lines.add(lineOf(key.start));
    }
    return [...lines].map(line => `${file}:${line} 请用 ${shared} 的 copyText 或 src/useCopyText.js`);
  } catch (error) { throw Error(`${file} 源码读坏：${error.message}`, { cause: error }); }
}

function sharedIssue(load = read) {
  try {
    const source = load(shared);
    fromDesktop('esbuild').transformSync(source, { loader: 'js', format: 'esm', sourcefile: shared });
    const { ast } = parse(shared, source);
    const exported = ast.body.some(node => node.type === 'ExportNamedDeclaration' && !node.source && (
      node.declaration?.id?.name === 'copyText' || node.declaration?.declarations?.some(declaration => [...bindings(declaration.id)].includes('copyText')) ||
      node.specifiers.some(specifier => (specifier.exported.name ?? specifier.exported.value) === 'copyText')
    ));
    if (!exported) return `${shared} 共用件读坏：缺少 copyText 导出`;
  } catch (error) { return `${shared} 共用件读坏：${error.message}`; }
}

test('桌面和手机只能经共用件写剪贴板', () => {
  const issues = [sharedIssue()].filter(Boolean);
  for (const file of [...sources('src'), ...sources('mobile')]) if (file !== shared) issues.push(...issuesIn(file));
  assert.equal(issues.join('\n'), '');
});

test('调用、解构和别名都报取剪贴板写方法的原行', () => {
  const source = [
    'navigator.clipboard.writeText(text);',
    'const { writeText: copy } = navigator.clipboard; copy(text);',
    "const clipboard = navigator.clipboard; clipboard?.['writeText'](text);",
    'const write = clipboard.writeText.bind(clipboard); write(text);',
    "const part = 'Text', key = `write${part}`; clipboard[key](text);",
    "function copyFrom({['write' + 'Text']: send}) { send(text); }",
    'const view = <button onClick={() => clipboard.writeText(text)} />;',
  ].join('\n');
  const file = 'mobile/example.jsx';
  assert.deepEqual(issuesIn(file, () => source), [1, 2, 3, 4, 5, 6, 7].map(line => `${file}:${line} 请用 ${shared} 的 copyText 或 src/useCopyText.js`));
});

test('计算属性报告未改写的 let，并以声明处的作用域解别名', () => {
  const file = 'mobile/nested/example.js';
  const source = [
    "let method = 'writeText';",
    "function send(clipboard) { clipboard[method]('sample'); }",
    'const alias = method;',
    "function sendAlias(clipboard, method) { clipboard[alias]('sample'); }",
    "function receive(clipboard) { let method = 'readText'; return clipboard[method](); }",
    "function unrelated() { let method = 'readText'; method += 'Suffix'; }",
  ].join('\n');
  assert.deepEqual(issuesIn(file, () => source), [2, 4].map(line => `${file}:${line} 请用 ${shared} 的 copyText 或 src/useCopyText.js`));
});

test('计算属性不把已改写的 let 初值误当运行时的读方法名', () => {
  const file = 'src/example.jsx';
  const prefix = "let method = 'writeText';\n";
  const readBack = 'clipboard[method]();';
  const writes = [
    "method = 'readText';",
    "({ method } = { method: 'readText' });",
    "for (method of ['readText']) {}",
    "function pick() { method = 'readText'; } pick();",
  ];
  for (const write of writes) assert.deepEqual(issuesIn(file, () => `${prefix}${write}\n${readBack}`), [], write);
});

test('注释、字符串、局部同名函数和剪贴板读取放行', () => {
  const source = [
    '// navigator.clipboard.writeText(text);',
    "const example = 'clipboard.writeText(text)';",
    'function writeText() {} writeText();',
    "const key = 'writeText'; function read(key) { return clipboard[key](); }",
    'const { readText: readClipboard } = navigator.clipboard; readClipboard();',
    'const view = <pre>clipboard.writeText(text)</pre>;',
  ].join('\n');
  assert.deepEqual(issuesIn('src/example.jsx', () => source), []);
});

test('没共用件、坏语法、只写同名函数却没导出都不放行', () => {
  assert.match(sharedIssue(() => { throw Error('ENOENT'); }), /copyText\.js 共用件读坏.*ENOENT/);
  assert.match(sharedIssue(() => 'export const copyText = ['), /copyText\.js 共用件读坏/);
  assert.match(sharedIssue(() => 'function copyText() {}'), /copyText\.js 共用件读坏.*缺少 copyText 导出/);
  assert.equal(sharedIssue(() => 'function local() {} export { local as copyText };'), undefined);
});

test('没声明的本地名字不能冒作 copyText 导出', () => {
  assert.match(sharedIssue(() => 'export { missing as copyText };'), /copyText\.js 共用件读坏：[\s\S]*missing/);
  assert.match(sharedIssue(() => 'function outer() { function missing() {} } export { missing as copyText };'), /copyText\.js 共用件读坏：[\s\S]*missing/);
  assert.equal(sharedIssue(() => 'export { local as copyText }; function local() {}'), undefined);
});
