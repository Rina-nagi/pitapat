const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadParser, productFiles } = require('./code-length');

const root = path.join(__dirname, '..');
const SCANNED = /^desktop\/renderer\/(?:src|mobile)\/.+\.(?:js|jsx|mjs)$/;

const GLOBALS = new Set([
  'globalThis', 'undefined', 'NaN', 'Infinity', 'Object', 'Function', 'Array', 'Number', 'String', 'Boolean', 'Symbol', 'BigInt',
  'Math', 'JSON', 'Date', 'RegExp', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError',
  'AggregateError', 'Promise', 'Proxy', 'Reflect', 'Map', 'Set', 'WeakMap', 'WeakSet', 'WeakRef', 'FinalizationRegistry',
  'ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'Atomics', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array',
  'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array', 'Intl',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURI', 'encodeURIComponent', 'decodeURI', 'decodeURIComponent',
  'self', 'window', 'document', 'navigator', 'location', 'history', 'screen', 'console', 'performance', 'crypto', 'caches',
  'localStorage', 'sessionStorage', 'indexedDB', 'fetch', 'Request', 'Response', 'Headers', 'URL', 'URLSearchParams',
  'AbortController', 'AbortSignal', 'Blob', 'File', 'FileReader', 'FormData', 'TextEncoder', 'TextDecoder',
  'ReadableStream', 'WritableStream', 'TransformStream', 'EventSource', 'WebSocket', 'BroadcastChannel', 'MessageChannel',
  'Event', 'EventTarget', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'Notification', 'Worker',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'structuredClone', 'atob', 'btoa',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'getComputedStyle', 'matchMedia',
  'ResizeObserver', 'MutationObserver', 'IntersectionObserver', 'Image', 'ImageData', 'createImageBitmap', 'OffscreenCanvas',
  'Node', 'Element', 'HTMLElement', 'DOMParser', 'Range', 'NodeFilter', 'Highlight', 'CSS', 'CSSStyleSheet', 'alert', 'confirm', 'prompt', 'clients', 'registration',
  'AudioContext', 'AudioWorkletNode', 'AudioWorkletProcessor', 'sampleRate', 'registerProcessor',
]);

const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const PLAIN = new Set([
  'ExpressionStatement', 'EmptyStatement', 'DebuggerStatement', 'ReturnStatement', 'IfStatement', 'ThrowStatement', 'TryStatement',
  'WhileStatement', 'DoWhileStatement', 'SwitchCase', 'ClassBody', 'ThisExpression', 'Super', 'ArrayExpression', 'ObjectExpression',
  'UpdateExpression', 'BinaryExpression', 'LogicalExpression', 'AssignmentExpression', 'ConditionalExpression', 'CallExpression',
  'NewExpression', 'SequenceExpression', 'YieldExpression', 'AwaitExpression', 'TemplateLiteral', 'TaggedTemplateExpression',
  'TemplateElement', 'Literal', 'ChainExpression', 'ImportExpression', 'SpreadElement', 'RestElement', 'ObjectPattern',
  'ArrayPattern', 'AssignmentPattern', 'ParenthesizedExpression', 'JSXElement', 'JSXFragment', 'JSXOpeningFragment',
  'JSXClosingFragment', 'JSXSpreadAttribute', 'JSXExpressionContainer', 'JSXEmptyExpression', 'JSXText', 'JSXSpreadChild',
  'PrivateIdentifier', 'ImportAttribute',
]);
const SKIPPED = new Set(['MetaProperty', 'ImportDeclaration', 'ExportAllDeclaration', 'JSXClosingElement', 'BreakStatement', 'ContinueStatement']);

const children = node => Object.entries(node).filter(([, value]) => Array.isArray(value) || typeof value?.type === 'string');

function* patternNames(pattern) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') yield pattern.name;
  else if (pattern.type === 'RestElement') yield* patternNames(pattern.argument);
  else if (pattern.type === 'AssignmentPattern') yield* patternNames(pattern.left);
  else if (pattern.type === 'ArrayPattern') for (const item of pattern.elements) yield* patternNames(item);
  else if (pattern.type === 'ObjectPattern') for (const prop of pattern.properties) yield* patternNames(prop.type === 'RestElement' ? prop : prop.value);
}

function lexicalNames(statement) {
  if (!statement) return [];
  if (statement.type === 'VariableDeclaration') return statement.kind === 'var' ? [] : statement.declarations.flatMap(decl => [...patternNames(decl.id)]);
  if (statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration') return statement.id ? [statement.id.name] : [];
  if (statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration') return lexicalNames(statement.declaration);
  if (statement.type === 'ImportDeclaration') return statement.specifiers.map(spec => spec.local.name);
  if (statement.type === 'LabeledStatement') return lexicalNames(statement.body);
  return [];
}

function* varNames(node) {
  if (!node || typeof node !== 'object' || FUNCTIONS.has(node.type) || node.type === 'StaticBlock') return;
  if (node.type === 'VariableDeclaration' && node.kind === 'var') for (const decl of node.declarations) yield* patternNames(decl.id);
  for (const [, value] of children(node)) for (const child of [value].flat()) yield* varNames(child);
}

function scan(source, file, parseAst) {
  const found = [], lineStarts = [0];
  for (let at = source.indexOf('\n'); at !== -1; at = source.indexOf('\n', at + 1)) lineStarts.push(at + 1);
  const line = node => { let low = 0, high = lineStarts.length - 1; while (low < high) { const mid = (low + high + 1) >> 1; if (lineStarts[mid] <= node.start) low = mid; else high = mid - 1; } return low + 1; };
  const report = (node, what) => found.push(`${file}:${line(node)} ${what}`);
  const scope = (parent, names) => ({ parent, names: new Set(names) });
  const resolves = (current, name) => { for (; current; current = current.parent) if (current.names.has(name)) return true; return GLOBALS.has(name); };
  const use = (node, current) => { if (!resolves(current, node.name)) report(node, node.name); };
  const statements = (list, current) => { for (const statement of list) visit(statement, current); };
  const block = (list, parent, extra = []) => { const current = scope(parent, [...extra, ...list.flatMap(lexicalNames)]); statements(list, current); };
  const declarePattern = (pattern, current) => {
    if (!pattern || pattern.type === 'Identifier') return;
    if (pattern.type === 'AssignmentPattern') { declarePattern(pattern.left, current); visit(pattern.right, current); }
    else if (pattern.type === 'RestElement') declarePattern(pattern.argument, current);
    else if (pattern.type === 'ArrayPattern') for (const item of pattern.elements) declarePattern(item, current);
    else if (pattern.type === 'ObjectPattern') for (const prop of pattern.properties) {
      if (prop.type === 'RestElement') declarePattern(prop, current);
      else { if (prop.computed) visit(prop.key, current); declarePattern(prop.value, current); }
    } else report(pattern, `<认不出的声明 ${pattern.type}>`);
  };
  const fn = (node, parent) => {
    const outer = node.type === 'FunctionExpression' && node.id ? scope(parent, [node.id.name]) : parent;
    const params = scope(outer, [...node.params.flatMap(param => [...patternNames(param)]), ...(node.type === 'ArrowFunctionExpression' ? [] : ['arguments'])]);
    for (const param of node.params) declarePattern(param, params);
    if (node.body.type !== 'BlockStatement') return visit(node.body, params);
    statements(node.body.body, scope(params, [...varNames(node.body), ...node.body.body.flatMap(lexicalNames)]));
  };
  const jsxObject = (name, current) => {
    if (name.type === 'JSXIdentifier') use(name, current);
    else if (name.type === 'JSXMemberExpression') jsxObject(name.object, current);
    else report(name, `<认不出的 JSX 标签 ${name.type}>`);
  };
  const jsxName = (name, current) => {
    if (name.type === 'JSXIdentifier') { if (!/^[a-z]/.test(name.name)) use(name, current); }
    else if (name.type === 'JSXMemberExpression') jsxObject(name.object, current);
    else if (name.type !== 'JSXNamespacedName') report(name, `<认不出的 JSX 标签 ${name.type}>`);
  };
  const forLoop = (node, current, head, rest) => {
    const inner = scope(current, lexicalNames(node[head]));
    for (const key of [head, ...rest]) visit(node[key], inner);
  };
  const HANDLERS = {
    Identifier: (node, current) => use(node, current),
    BlockStatement: (node, current) => block(node.body, current),
    StaticBlock: (node, current) => block(node.body, scope(current, [...varNames({ type: 'Program', body: node.body })])),
    FunctionDeclaration: fn, FunctionExpression: fn, ArrowFunctionExpression: fn,
    ClassDeclaration: (node, current) => { visit(node.superClass, current); visit(node.body, current); },
    ClassExpression: (node, current) => { visit(node.superClass, current); visit(node.body, node.id ? scope(current, [node.id.name]) : current); },
    MethodDefinition: (node, current) => { if (node.computed) visit(node.key, current); visit(node.value, current); },
    PropertyDefinition: (node, current) => { if (node.computed) visit(node.key, current); visit(node.value, current); },
    Property: (node, current) => { if (node.computed) visit(node.key, current); visit(node.value, current); },
    MemberExpression: (node, current) => { visit(node.object, current); if (node.computed) visit(node.property, current); },
    UnaryExpression: (node, current) => { if (node.operator !== 'typeof' || node.argument.type !== 'Identifier') visit(node.argument, current); },
    LabeledStatement: (node, current) => visit(node.body, current),
    VariableDeclaration: (node, current) => { for (const decl of node.declarations) { declarePattern(decl.id, current); visit(decl.init, current); } },
    CatchClause: (node, current) => { const inner = scope(current, [...patternNames(node.param)]); declarePattern(node.param, inner); visit(node.body, inner); },
    SwitchStatement: (node, current) => { visit(node.discriminant, current); const inner = scope(current, node.cases.flatMap(item => item.consequent.flatMap(lexicalNames))); statements(node.cases, inner); },
    ForStatement: (node, current) => forLoop(node, current, 'init', ['test', 'update', 'body']),
    ForInStatement: (node, current) => forLoop(node, current, 'left', ['right', 'body']),
    ForOfStatement: (node, current) => forLoop(node, current, 'left', ['right', 'body']),
    ExportNamedDeclaration: (node, current) => {
      visit(node.declaration, current);
      if (!node.source) for (const spec of node.specifiers) visit(spec.local, current);
    },
    ExportDefaultDeclaration: (node, current) => visit(node.declaration, current),
    JSXOpeningElement: (node, current) => { jsxName(node.name, current); statements(node.attributes, current); },
    JSXAttribute: (node, current) => visit(node.value, current),
  };
  function visit(node, current) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return statements(node, current);
    if (HANDLERS[node.type]) return HANDLERS[node.type](node, current);
    if (SKIPPED.has(node.type)) return;
    if (!PLAIN.has(node.type)) return report(node, `<认不出的写法 ${node.type}>`);
    for (const [, value] of children(node)) visit(value, current);
  }
  let ast;
  try {
    ast = parseAst(source, { jsx: true, allowReturnOutsideFunction: true });
  } catch (error) {
    return [`${file} 解析不了：${error.message}`];
  }
  if (ast?.type !== 'Program') return [`${file} 解析出来不是 Program`];
  block(ast.body, null, [...varNames(ast)]);
  return found;
}

let parseAst;
test.before(async () => { parseAst = await loadParser(root); });
const names = source => scan(source, 'x.jsx', parseAst).map(entry => entry.replace(/^x\.jsx:/, ''));

test('界面源码里用到的名字都声明过、import 过或在全局名单上', () => {
  const files = productFiles(root).filter(file => SCANNED.test(file));
  assert.ok(files.some(file => file.endsWith('/useCrew.js')) && files.some(file => file.startsWith('desktop/renderer/mobile/')), '没扫到界面源码');
  const found = files.flatMap(file => scan(fs.readFileSync(path.join(root, file), 'utf8'), file, parseAst));
  assert.deepEqual(found, [], `用了没声明的名字（文件:行 名字），补 import 或声明；真是浏览器全局就加进 GLOBALS：\n${found.join('\n')}`);
});

test('该红：没声明的名字换几种写法都报出来，带行号', () => {
  assert.deepEqual(names('missing();'), ['1 missing']);
  assert.deepEqual(names('function a() { const x = 1; return x; }\nfunction b() { return x; }'), ['2 x']);
  assert.deepEqual(names('{ let y = 1; }\ny;'), ['2 y']);
  assert.deepEqual(names('if (ok) { const z = 1; } else { z; }\nconst ok = 1;'), ['1 z']);
  assert.deepEqual(names('for (let i = 0; i < 1; i++) {}\ni;'), ['2 i']);
  assert.deepEqual(names('try {} catch (error) {}\nerror;'), ['2 error']);
  assert.deepEqual(names('const obj = {};\nconst { a = fallback, [key]: b } = obj;'), ['2 fallback', '2 key']);
  assert.deepEqual(names('function f(a = preset, { b } = { b: other }) { return a + b; }'), ['1 preset', '1 other']);
  assert.deepEqual(names('function draw(value = label) { const label = 1; return value; }'), ['1 label']);
  assert.deepEqual(names('function draw(value = later) { var later = 1; return value; }'), ['1 later']);
  assert.deepEqual(names('function draw(value = inner) { function inner() {} return value; }'), ['1 inner']);
  assert.deepEqual(names('const draw = ({ value } = { value: hidden }) => { let hidden; return value; };'), ['1 hidden']);
  assert.deepEqual(names('switch (mode) { case 1: { const inCase = 1; } }\ninCase;'), ['1 mode', '2 inCase']);
  assert.deepEqual(names('switch (1) { case 1: const shared = 1; }\nshared;'), ['2 shared']);
  assert.deepEqual(names('const f = function inner() {};\ninner();\nconst K = class Named {};\nNamed;'), ['2 inner', '4 Named']);
  assert.deepEqual(names('const el = <Missing>{value}</Missing>;'), ['1 Missing', '1 value']);
  assert.deepEqual(names('const el = <Ns.Item attr={handler} {...rest} />;'), ['1 Ns', '1 handler', '1 rest']);
  assert.deepEqual(names('const el = <ns.item />;'), ['1 ns']);
  assert.deepEqual(names('const o = { shorthand, [computed]: 1, k: v };'), ['1 shorthand', '1 computed', '1 v']);
  assert.deepEqual(names('export { notDeclared };\nexport default alsoMissing;'), ['1 notDeclared', '2 alsoMissing']);
  assert.deepEqual(names('leaked = 1;\n({ a: target } = {});'), ['1 leaked', '2 target']);
  assert.deepEqual(names('const o = {};\no[index]; o?.[other]; `${tpl}`; tag`x`;'), ['2 index', '2 other', '2 tpl', '2 tag']);
  assert.deepEqual(names('class K extends Base { [dyn]() {} field = init; static { inStatic; } }'), ['1 Base', '1 dyn', '1 init', '1 inStatic']);
  assert.deepEqual(names('const f = () => arguments;'), ['1 arguments']);
  assert.deepEqual(names('process.env; Buffer; global; require;'), ['1 process', '1 Buffer', '1 global', '1 require']);
});

test('该红：认不出的写法、解析不了的文件也红，不当成不相干放过', () => {
  assert.deepEqual(scan('', 'odd.js', () => ({ type: 'Program', body: [{ type: 'WithStatement', start: 0 }] })), ['odd.js:1 <认不出的写法 WithStatement>']);
  const broken = scan('const = ;', 'broken.js', parseAst);
  assert.equal(broken.length, 1); assert.match(broken[0], /^broken\.js 解析不了/);
});

test('该绿：声明过、import 过、全局的，和不算引用的位置', () => {
  assert.deepEqual(names([
    "import React, { useState as useLocal } from 'react';",
    "import * as all from './all.js';",
    'function early() { return later + hoisted() + useLocal + all.x + React; }',
    'const later = 1;',
    'function hoisted() { return arguments.length; }',
    '{ var fromBlock = 1; }',
    'fromBlock;',
    '{ function inBlock() {} inBlock(); }',
    'const { a, b: [c], ...rest } = { b: [] };',
    'a + c + rest;',
    'try { early(); } catch ({ message }) { message; }',
    'switch (later) { case 1: { const inner = 1; inner; break; } case 2: const shared = 1; shared; }',
    'outer: for (const item of [1]) { for (let i = 0; i < item; i++) continue outer; break outer; }',
    'for (const key in {}) key;',
    'const fact = function self2(n) { return n ? self2(n - 1) : 1; };',
    'const Klass = class Inner { field = 1; static make() { return new Inner(); } method() { return this.field; } };',
    'const obj = { key: 1, method() {} };',
    'obj.notAName; obj?.alsoNot;',
    "export { a as b } from './elsewhere.js';",
    'export { later as alias, c };',
    'export default fact;',
    'export function exported() { return Klass; }',
    'import.meta.url;',
    "if (typeof maybeGlobal === 'undefined') {}",
    'const Comp = () => <div className="x" onClick={early}><Klass.Item /><span>{c}</span></div>;',
    'const frag = <><Comp data-x="1" /></>;',
    'window; self; Promise; createImageBitmap; fetch; new URL("x:");',
    'const f2 = (x = later, { y } = { y: x }) => x + y;',
    'const label = 0;',
    'function draw(value = label, other = value, count = arguments.length) { const label = 1; return value + other + count + label; }',
  ].join('\n')), []);
});
