const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const { createRequire, SourceMap } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { loadParser } = require('./code-length');
const { assertLedgerShrinks } = require('./ledger-fork-point');

const repo = path.join(__dirname, '..'), root = path.join(repo, 'desktop/renderer');
const shared = 'src/useOverlayDismiss.js';
const ledger = 'test/fixtures/renderer-overlay-dismiss-exceptions.tsv';
const fromDesktop = createRequire(path.join(repo, 'desktop/package.json'));
const extension = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const typescript = /\.(?:[cm]?ts|tsx)$/;
const globalObject = Symbol(), documentObject = Symbol(), windowObject = Symbol(), listenerMethod = Symbol(), absent = Symbol();
const globals = new Map([['document', documentObject], ['window', windowObject], ['globalThis', globalObject]]);
const events = new Set(['pointerdown', 'mousedown', 'focusin']);
const varScopes = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'StaticBlock']);
const blockScopes = new Set(['BlockStatement', 'CatchClause', 'SwitchStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'ClassDeclaration', 'ClassExpression']);
let parseAst;
test.before(async () => { parseAst = await loadParser(repo); });

const utf8 = file => new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file));
const read = file => utf8(path.join(root, file));

function* sources(dir) {
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) yield* sources(file);
    else if (extension.test(file)) yield file;
  }
}

function bindPattern(pattern, init, scope, owner, steps = []) {
  if (!pattern) return;
  const descend = (child, step) => bindPattern(child, step ? init : null, scope, owner, step ? [...steps, step] : []);
  if (pattern.type === 'Identifier') owner.names.set(pattern.name, { init, steps, scope });
  if (pattern.type === 'AssignmentPattern') descend(pattern.left, pattern);
  if (pattern.type === 'RestElement') descend(pattern.argument);
  if (pattern.type === 'ArrayPattern') for (const item of pattern.elements) descend(item);
  if (pattern.type === 'ObjectPattern') for (const prop of pattern.properties) descend(prop.value || prop.argument, prop.key && prop);
}

function* walk(node, scope = { names: new Map(), varScope: true }, parent) {
  if (!node?.type) return;
  if (['FunctionDeclaration', 'ClassDeclaration'].includes(node.type)) bindPattern(node.id, null, scope, scope);
  if (varScopes.has(node.type) || blockScopes.has(node.type)) scope = { names: new Map(), parent: scope, varScope: varScopes.has(node.type) };
  if (['FunctionExpression', 'ClassExpression', 'ClassDeclaration'].includes(node.type)) bindPattern(node.id, null, scope, scope);
  for (const prop of [...(node.params ?? []), node.param]) bindPattern(prop, null, scope, scope);
  if (node.type === 'ImportDeclaration') for (const item of node.specifiers) bindPattern(item.local, null, scope, scope);
  if (node.type === 'VariableDeclarator') {
    let owner = scope;
    if (parent.kind === 'var') while (!owner.varScope) owner = owner.parent;
    bindPattern(node.id, node.init, scope, owner);
  }
  yield { node, scope };
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) for (const entry of child) yield* walk(entry, scope, node);
    else yield* walk(child, scope, node);
  }
}

function bindingOf(scope, name) {
  while (scope && !scope.names.has(name)) scope = scope.parent;
  return scope?.names.get(name);
}

function invalidateWrites(nodes) {
  for (const { node, scope } of nodes) {
    const target = node.type === 'UpdateExpression' ? node.argument : ['AssignmentExpression', 'ForOfStatement', 'ForInStatement'].includes(node.type) ? node.left : null;
    const written = { names: new Map() };
    bindPattern(target, null, scope, written);
    for (const name of written.names.keys()) {
      const entry = bindingOf(scope, name);
      if (entry) entry.init = null;
    }
  }
}

function getProp(object, key) {
  if (typeof object === 'function') return object(key);
  if (object === undefined && key === 'ownerDocument') return documentObject;
  if ([globalObject, windowObject].includes(object)) return key === 'addEventListener' ? listenerMethod : globals.get(key);
  if (object === documentObject) {
    if (key === 'defaultView') return windowObject;
    if (key === 'addEventListener') return listenerMethod;
  }
}

function propertyKey(node, value) {
  const key = node.property ?? node.key;
  return node.computed ? value(key) : key.name ?? key.value;
}

function literalProperty(properties, key, value) {
  if (typeof key !== 'string') return;
  let inherited = key in Object.prototype;
  for (let i = properties.length - 1; i >= 0; i--) {
    const prop = properties[i];
    if (prop.type === 'SpreadElement') return;
    const name = propertyKey(prop, value);
    if (name === undefined) return;
    if (name === '__proto__' && !prop.computed && !prop.shorthand && !prop.method && prop.kind === 'init') inherited = true;
    else if (name === key) return prop.kind === 'init' ? value(prop.value) : undefined;
  }
  return inherited ? undefined : absent;
}

function resolveBinding(binding, path) {
  const value = node => resolve(node, binding.scope, path);
  return binding.steps.reduce((object, step) => step.type === 'AssignmentPattern'
    ? (object === absent ? value(step.right) : object)
    : getProp(object, propertyKey(step, value)), value(binding.init));
}

function resolve(node, scope, seen = new Set()) {
  if (!node || seen.has(node)) return;
  const path = new Set([...seen, node]);
  const value = child => resolve(child, scope, path);
  const key = prop => propertyKey(prop, value);
  if (node.type === 'Identifier') {
    const binding = bindingOf(scope, node.name);
    return binding ? resolveBinding(binding, path) : node.name === 'undefined' ? absent : globals.get(node.name);
  }
  if (node.type === 'Literal') return node.value;
  if (node.type === 'ObjectExpression') return name => literalProperty(node.properties, name, value);
  if (node.type === 'MemberExpression') return getProp(value(node.object), key(node));
  if (node.type === 'ChainExpression') return value(node.expression);
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = value(node.left), right = value(node.right);
    if (typeof left === 'string' && typeof right === 'string') return left + right;
  }
  if (node.type === 'TemplateLiteral') {
    const pieces = node.expressions.map(value);
    if (pieces.every(part => typeof part === 'string')) return node.quasis.map((part, i) => part.value.cooked + (pieces[i] ?? '')).join('');
  }
  if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && key(node.callee) === 'bind' && value(node.callee.object) === listenerMethod) return listenerMethod;
}

function parse(file, source) {
  let code = source, map;
  if (typescript.test(file)) {
    const result = fromDesktop('esbuild').transformSync(source, { loader: file.endsWith('.tsx') ? 'tsx' : 'ts', jsx: 'preserve', sourcemap: 'external', sourcefile: file });
    code = result.code;
    map = new SourceMap(JSON.parse(result.map));
  }
  const lineOf = at => {
    const before = code.slice(0, at).split('\n'), index = before.length - 1;
    return 1 + (map?.findEntry(index, before.at(-1).length).originalLine ?? index);
  };
  return { ast: parseAst(code, { jsx: true }), lineOf };
}

function sites(file, source) {
  const { ast, lineOf } = parse(file, source), nodes = [...walk(ast)];
  invalidateWrites(nodes);
  return nodes.flatMap(({ node, scope }) => {
    if (node.type !== 'CallExpression') return [];
    const value = expr => resolve(expr, scope);
    if (value(node.callee) === listenerMethod && events.has(value(node.arguments[0]))) return [lineOf(node.start)];
    const callee = node.callee;
    if (callee.type !== 'MemberExpression' || value(callee.object) !== listenerMethod) return [];
    const method = callee.computed ? value(callee.property) : callee.property.name;
    const event = method === 'call' ? node.arguments[1] : method === 'apply' ? node.arguments[1]?.elements?.[0] : null;
    return events.has(value(event)) ? [lineOf(node.start)] : [];
  });
}

function readExceptions(load = () => utf8(path.join(repo, ledger))) {
  try {
    const text = load().replace(/\r\n/g, '\n').replace(/\n$/, '');
    const rows = new Map(), lines = text ? text.split('\n') : [];
    for (const [index, line] of lines.entries()) {
      const [file, count, why, extra] = line.split('\t');
      assert.ok(/^mobile\/[\w/-]+\.jsx$/.test(file) && count === '1' && why?.trim() && extra === undefined && !rows.has(file), `第 ${index + 1} 行无效或重复`);
      rows.set(file, Number(count));
    }
    return rows;
  } catch (error) { throw Error(`${ledger} 例外表读坏：${error.message}`, { cause: error }); }
}

function scan(files, exceptions, load = read) {
  const issues = [];
  for (const file of files) {
    if (file === shared) continue;
    const lines = sites(file, load(file)), allowed = exceptions.get(file) || 0;
    if (lines.length < allowed) issues.push(`${file} 例外计数只许减：实际 ${lines.length}，表上 ${allowed}`);
    if (lines.length > allowed) for (const line of lines) issues.push(`${file}:${line} 请用 ${shared}；本文件允许 ${allowed} 处，实有 ${lines.length} 处`);
    exceptions.delete(file);
  }
  for (const file of exceptions.keys()) issues.push(`${file} 例外文件不存在，把它移出例外表`);
  return issues;
}

function readShared(load = read) {
  try { parse(shared, load(shared)); }
  catch (error) { throw Error(`${shared} 共用件读坏：${error.message}`, { cause: error }); }
}

test('界面全局浮层监听只在共用件或具名例外内挂', () => {
  readShared();
  const issues = scan([...sources('src'), ...sources('mobile')], readExceptions());
  assert.equal(issues.join('\n'), '');
});

test('浮层例外旧账只许减：条数不超过合并基点', t => {
  assertLedgerShrinks(t, repo, ledger, text => ({ 条数: readExceptions(() => text).size }));
});

test('按实际绑定识别 document、window、计算属性、解构，再按原行报告', () => {
  const source = [
    "document.addEventListener('pointerdown', close);",
    "const doc = document, key = 'addEventListener';",
    "function focus(document) { doc[key]('focusin', close); }",
    "const { [key]: listen } = window; listen('mousedown', close);",
    "const alias = listen; alias.call(window, 'pointerdown', close);",
    "const { ownerDocument: localDoc } = target; localDoc.addEventListener('pointerdown', close);",
    "const fn = window.addEventListener.bind(window); fn('focusin', close);",
  ].join('\n');
  assert.deepEqual(sites('src/example.jsx', source), [1, 3, 4, 5, 6, 7]);
});

test('带默认值的解构保留源属性，只在值确实缺失时用默认值', () => {
  const file = 'mobile/nested/Probe.jsx';
  const source = [
    'const { addEventListener: add = noop } = document;',
    "add.call(document, 'focusin', mark);",
    "const key = 'addEventListener', { document: { [key]: listen = noop } = local } = window;",
    "listen.call(document, 'pointerdown', mark);",
    'const { addEventListener: fallback = document.addEventListener } = {};',
    "fallback.call(document, 'focusin', mark);",
    'const { addEventListener: own = document.addEventListener } = { addEventListener: noop };',
    "own('focusin', mark);",
  ].join('\n');
  assert.deepEqual(scan([file], new Map(), () => source), [2, 4, 6].map(line => `${file}:${line} 请用 ${shared}；本文件允许 0 处，实有 3 处`));
});

test('同名普通对象属性不冒充 DOM 文档，真实文档别名仍拦', () => {
  const source = [
    'const wrapper = { ownerDocument: localElement };',
    "wrapper.ownerDocument.addEventListener('focusin', mark);",
    'const alias = wrapper, { ownerDocument: localDoc } = alias;',
    "localDoc.addEventListener('pointerdown', mark);",
    'const node = root.current, doc = node.ownerDocument;',
    "doc.addEventListener('pointerdown', mark);",
    'const wrapped = { ownerDocument: document };',
    "wrapped.ownerDocument.addEventListener('mousedown', mark);",
  ].join('\n');
  assert.deepEqual(sites('src/Example.jsx', source), [6, 8]);
});

test('节点自己的监听、局部同名对象、取消监听和注释仍放行', () => {
  const source = [
    "// document.addEventListener('focusin', discard);",
    "viewport.addEventListener('pointerdown', mark);",
    "window.removeEventListener('pointerdown', close);",
    "document.addEventListener('scroll', close);",
    "function local(document, window) { const { addEventListener } = window; addEventListener('mousedown', log); document.addEventListener('focusin', log); }",
    "const doc = document; function local(doc) { doc.addEventListener('pointerdown', log); }",
  ].join('\n');
  assert.deepEqual(sites('src/example.jsx', source), []);
});

test('例外表坏了、例外文件多一次和共用文件不在都报红，空表和减少条数能读', () => {
  assert.deepEqual([...readExceptions(() => '')], []);
  assert.deepEqual([...readExceptions(() => 'mobile/One.jsx\t1\t说明')], [['mobile/One.jsx', 1]]);
  assert.throws(() => readExceptions(() => 'mobile/One.jsx\t1\t\nmobile/Two.jsx\t1\t说明'), /例外表读坏.*第 1 行/);
  assert.throws(() => readExceptions(() => 'mobile/One.jsx\t2\t说明\nmobile/Two.jsx\t1\t说明'), /例外表读坏.*第 1 行/);
  const file = 'mobile/One.jsx', good = "document.addEventListener('pointerdown', remember);";
  assert.deepEqual(scan([file], new Map([[file, 1]]), () => good), []);
  assert.match(scan([file], new Map([[file, 1]]), () => `${good}\n${good}`).join('\n'), /mobile\/One.jsx:2 请用 src\/useOverlayDismiss.js/);
  assert.throws(() => readShared(() => { throw Error('ENOENT'); }), /useOverlayDismiss.js 共用件读坏.*ENOENT/);
});
