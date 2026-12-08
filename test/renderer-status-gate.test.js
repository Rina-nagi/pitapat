const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const { createRequire, SourceMap } = require('node:module');
const path = require('node:path');
const test = require('node:test');

const repo = path.join(__dirname, '..');
const root = path.join(repo, 'desktop', 'renderer');
const fromDesktop = createRequire(path.join(root, '..', 'package.json'));
const { transformSync } = fromDesktop('esbuild');
const { parseAst } = fromDesktop('rollup/parseAst');
const shared = new Set(['src/StatusMessage.jsx', 'src/Field.jsx']);
const roleAlert = 'role="alert"';
const stateClass = /^(?:[\w*][\w-]*-)?(empty|error|loading)$/;
const loadingText = /^(正在读|正在加载|加载中|读取中)/;
const bareLoading = '原生元素内直接写读中';
const sharedLoading = Symbol('shared LoadingState');

const read = file => new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path.join(root, file)));

function* jsxFiles(dir) {
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) yield* jsxFiles(file);
    else if (file.endsWith('.jsx') && !shared.has(file)) yield file;
  }
}

const functions = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const blocks = new Set(['BlockStatement', 'SwitchStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'CatchClause', 'ClassExpression', 'ClassDeclaration']);

function* bindings(pattern) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') yield pattern.name;
  if (pattern.type === 'RestElement') yield* bindings(pattern.argument);
  if (pattern.type === 'AssignmentPattern') yield* bindings(pattern.left);
  if (pattern.type === 'ArrayPattern') for (const item of pattern.elements) yield* bindings(item);
  if (pattern.type === 'ObjectPattern') for (const prop of pattern.properties) yield* bindings(prop.value || prop.argument);
}

function bindingOf(scope, name) {
  for (let current = scope; current; current = current.parent) if (current.names.has(name)) return current;
}

function* walk(node, file, scope = { names: new Map() }, functionScope = scope, insideLoading = false) {
  if (!node?.type) return;
  if (['ClassDeclaration', 'FunctionDeclaration'].includes(node.type) && node.id) scope.names.set(node.id.name, null);
  if (functions.has(node.type)) {
    scope = functionScope = { names: new Map(), parent: scope };
    if (node.id) scope.names.set(node.id.name, null);
    for (const param of node.params) for (const name of bindings(param)) scope.names.set(name, null);
  } else if (blocks.has(node.type)) scope = { names: new Map(), parent: scope };
  if (node.type === 'CatchClause') for (const name of bindings(node.param)) scope.names.set(name, null);
  if (node.type === 'ImportDeclaration') for (const spec of node.specifiers) {
    const source = node.source.value;
    const fromShared = /^\.\.?\//.test(source) && path.posix.join(path.posix.dirname(file), source) === 'src/StatusMessage.jsx';
    scope.names.set(spec.local.name, fromShared && spec.imported?.name === 'LoadingState' ? sharedLoading : null);
  }
  if (node.type === 'VariableDeclaration') for (const decl of node.declarations) {
    const target = node.kind === 'var' ? functionScope : scope;
    for (const name of bindings(decl.id)) target.names.set(name, node.kind === 'const' && decl.id.type === 'Identifier' ? decl.init : null);
  }
  yield { node, scope, insideLoading };
  if (node.type === 'CallExpression' && node.callee.name === '__statusGateJSX') {
    const [tag, props, ...children] = node.arguments;
    const loading = tag?.type === 'Identifier' && bindingOf(scope, tag.name)?.names.get(tag.name) === sharedLoading;
    yield* walk(props, file, scope, functionScope, insideLoading);
    for (const child of children) yield* walk(child, file, scope, functionScope, insideLoading || loading);
    return;
  }
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) for (const item of child) yield* walk(item, file, scope, functionScope, insideLoading);
    else yield* walk(child, file, scope, functionScope, insideLoading);
  }
}

const keyOf = ({ key, computed }) => computed || key?.type === 'Literal' ? key?.value : key?.name;

function* values(node, classes, scope, seen = new Set()) {
  if (!node) return;
  const strings = (child, asClasses = classes) => values(child, asClasses, scope, seen);
  if (node.type === 'Identifier') {
    const binding = bindingOf(scope, node.name);
    const init = binding?.names.get(node.name);
    if (init && init !== sharedLoading && !seen.has(init)) yield* values(init, classes, binding, new Set([...seen, init]));
    return;
  }
  if (node.type === 'Literal' && typeof node.value === 'string') yield node.value;
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    for (const left of strings(node.left, false)) for (const right of strings(node.right, false)) yield left + right;
  }
  if (node.type === 'TemplateLiteral') {
    let parts = [node.quasis[0].value.cooked];
    for (const [i, expression] of node.expressions.entries()) {
      const options = [...strings(expression, false)];
      parts = parts.flatMap(part => (options.length ? options : ['*']).map(value => part + value + node.quasis[i + 1].value.cooked));
    }
    yield* parts;
  }
  if (node.type === 'ConditionalExpression') {
    yield* strings(node.consequent);
    yield* strings(node.alternate);
  }
  if (node.type === 'LogicalExpression') {
    if (node.operator !== '&&') yield* strings(node.left);
    yield* strings(node.right);
  }
  if (!classes) return;
  if (node.type === 'ArrayExpression') for (const item of node.elements) yield* strings(item);
  if (node.type === 'ObjectExpression') for (const prop of node.properties) yield keyOf(prop) ?? '';
  if (node.type === 'CallExpression') {
    if (['clsx', 'classnames', 'classNames'].includes(node.callee.name)) for (const arg of node.arguments) yield* strings(arg);
    if (node.callee.type === 'MemberExpression' && node.callee.property.name === 'join') yield* strings(node.callee.object);
  }
}

function* propsIn(node) {
  if (node?.type === 'ObjectExpression') for (const prop of node.properties) {
    if (prop.type === 'SpreadElement') yield* propsIn(prop.argument);
    else yield prop;
  }
  if (node?.type === 'ConditionalExpression') {
    yield* propsIn(node.consequent);
    yield* propsIn(node.alternate);
  }
  if (node?.type === 'LogicalExpression') {
    yield* propsIn(node.left);
    yield* propsIn(node.right);
  }
}

function textPart(node, text) {
  return { text, start: text.trimStart() ? node : null, known: true };
}

function* templateText({ quasis, expressions }, index = 0, prefix = textPart(quasis[0], quasis[0].value.cooked)) {
  if (index === expressions.length || !prefix.known || loadingText.test(prefix.text.trimStart())) {
    yield prefix;
    return;
  }
  const tail = textPart(quasis[index + 1], quasis[index + 1].value.cooked);
  for (const part of directText(expressions[index])) {
    yield* templateText({ quasis, expressions }, index + 1, {
      text: prefix.text + part.text + (part.known ? tail.text : ''),
      start: prefix.start || part.start || (part.known ? tail.start : null),
      known: part.known,
    });
  }
}

function* directText(node) {
  if (node.type === 'Literal' && typeof node.value === 'string') yield textPart(node, node.value);
  else if (node.type === 'TemplateLiteral') yield* templateText(node);
  else if (node.type === 'ConditionalExpression') {
    yield* directText(node.consequent);
    yield* directText(node.alternate);
  } else if (node.type === 'LogicalExpression') {
    if (node.operator === '&&') yield { text: '', start: null, known: false };
    else for (const part of directText(node.left)) if (node.operator !== '||' || part.text || !part.known) yield part;
    yield* directText(node.right);
  } else yield { text: '', start: null, known: false };
}

function originalPosition(code, lines, node) {
  const before = code.slice(0, node.start).split('\n');
  const { originalLine, originalColumn } = lines.findEntry(before.length - 1, before.at(-1).length);
  if (!Number.isInteger(originalLine)) throw Error('不能定位 JSX 原行');
  return { line: originalLine, column: originalColumn };
}

function textLine(code, lines, sourceLines, node) {
  const { line, column } = originalPosition(code, lines, node);
  const head = sourceLines[line].slice(column);
  const start = node.type === 'TemplateElement' ? head.replace(/^[`}]/, '') : head.replace(/^["']/, '');
  let index = line;
  for (let segment = start; /^\s*(?:\\)?$/u.test(segment); segment = sourceLines[++index]) {
    if (index + 1 === sourceLines.length) throw Error('不能定位 JSX 读中文字');
  }
  return index + 1;
}

function occurrences(file, load = read) {
  try {
    const source = load(file);
    const { code, map } = transformSync(source, { loader: 'jsx', jsxFactory: '__statusGateJSX', sourcemap: 'external', sourcefile: file });
    const lines = new SourceMap(JSON.parse(map)), sourceLines = source.split(/\r\n|[\r\n]/), found = [];
    for (const { node, scope, insideLoading } of [...walk(parseAst(code), file)]) {
      if (node.type !== 'CallExpression' || node.callee.name !== '__statusGateJSX') continue;
      const [tag, props, ...children] = node.arguments;
      for (const prop of propsIn(props)) {
        const key = keyOf(prop);
        if (key !== 'className' && key !== 'role') continue;
        const items = [...values(prop.value, key === 'className', scope)].flatMap(value => value.split(/\s+/));
        const states = key === 'role' ? items.includes('alert') ? [roleAlert] : [] : items.filter(value => stateClass.test(value));
        for (const item of new Set(states)) found.push({ item, line: originalPosition(code, lines, prop).line + 1 });
      }
      if (insideLoading || tag.type !== 'Literal' || !/^[a-z]/.test(tag.value)) continue;
      const matchedLines = new Set();
      for (const child of children) for (const { text, start } of directText(child)) {
        if (loadingText.test(text.trimStart())) matchedLines.add(textLine(code, lines, sourceLines, start));
      }
      for (const line of [...matchedLines].sort((a, b) => a - b)) found.push({ item: bareLoading, line });
    }
    return found;
  } catch (error) { throw Error(`${file}：规则扫描读坏：${error.message}`, { cause: error }); }
}

function collect(files = [...jsxFiles('src'), ...jsxFiles('mobile')], load = read) {
  const actual = new Map();
  for (const file of files) for (const { item, line } of occurrences(file, load)) {
    const key = `${file}\t${item}`;
    if (!actual.has(key)) actual.set(key, []);
    actual.get(key).push(line);
  }
  return actual;
}

function violations(actual) {
  return [...actual].map(([key, lines]) => {
    const [file, item] = key.split('\t');
    const kind = stateClass.exec(item)?.[1];
    const component = kind === 'empty' ? 'EmptyState' : kind === 'loading' || item === bareLoading ? 'LoadingState' : 'ErrorState';
    return `${file}:${lines.join(',')} ${item}；请用 <${component}>`;
  });
}

test('界面的状态类名、裸 alert 或原生读中文字请用共用组件', () => {
  assert.equal(violations(collect()).join('\n'), '');
});

test('状态门认 JSX 属性和分支，不把示例、注释和相邻词当成状态', () => {
  const file = 'src/Example.jsx';
  const source = `const example = '<div className="ignore-error" role="alert"/>';
    function Panel({ busy }) {
      return <>
        {/* <div role="alert"/> */}
        <div id="x-error" className="board-state-note dialog-error-with-actions" role="alertdialog" />
        <div role={'alert'} className={'card pane-empty'} />
        <div className={busy ? 'pane-loading' : \`other \${busy && 'pane-error'}\`} title="相邻" />
        <div {...{ role: busy ? 'status' : 'alert', className: clsx('row', {'notice-error': !busy}) }} />
      </>;
    }`;
  const actual = collect([file], () => source);
  assert.deepEqual(violations(actual), [
    'src/Example.jsx:6,8 role="alert"；请用 <ErrorState>',
    'src/Example.jsx:6 pane-empty；请用 <EmptyState>',
    'src/Example.jsx:7 pane-loading；请用 <LoadingState>',
    'src/Example.jsx:7 pane-error；请用 <ErrorState>',
    'src/Example.jsx:8 notice-error；请用 <ErrorState>',
  ]);
});

test('JSX 直接写或经同文件 const 引用都报使用行和组件，内层同名绑定不误报', () => {
  const file = 'src/Example.jsx';
  const source = [
    `const notice = 'notice-error', alias = notice, role = 'alert';`,
    `const direct = <p className="notice-error" />;`,
    `const indirect = <p className={alias} role={role} />;`,
    `function Shadow(notice) { return <p className={notice} />; }`,
    `function Local() { const notice = 'local-' + 'loading'; return <p className={notice} />; }`,
    `function Safe() { const notice = 'row'; return <p className={notice} />; }`,
  ].join('\n');
  assert.deepEqual(violations(collect([file], () => source)), [
    'src/Example.jsx:2,3 notice-error；请用 <ErrorState>',
    'src/Example.jsx:3 role="alert"；请用 <ErrorState>',
    'src/Example.jsx:5 local-loading；请用 <LoadingState>',
  ]);
});

test('状态门按整词认类名，在原生元素识别直接写的读中并指出使用行', () => {
  const source = [
    `import { LoadingState as Reading } from './StatusMessage.jsx'; import { LoadingState as Other } from './other/StatusMessage.jsx';`,
    `const text = '读取中…', variant = clsx('card', { error: true });`,
    `const panel = <p className={variant}>正在读设置…</p>;`,
    `const compact = <span className={ready ? 'empty' : \`card \${ready && 'loading'}\`}>{ready ? '完成' : \`正在加载 \${name}\`}</span>;`,
    `const fallback = <p>{name || (busy && '加载中…')}</p>;`,
    `const pending = <strong>{value ?? '读取中'}</strong>;`,
    `const safe = <Panel loadingText="正在读取…"><p className="board-state-note">{text}</p></Panel>;`,
    `const shared = <Reading as="section"><h2>正在读取…</h2></Reading>;`,
    `function Shadow(Reading) { return <Reading><p>正在读取…</p></Reading>; }`,
    `const nonShared = <Other><p>读取中…</p></Other>;`,
  ].join('\n');
  assert.deepEqual(violations(collect(['src/Example.jsx'], () => source)), [
    'src/Example.jsx:3 error；请用 <ErrorState>',
    'src/Example.jsx:3,4,5,6,9,10 原生元素内直接写读中；请用 <LoadingState>',
    'src/Example.jsx:4 empty；请用 <EmptyState>',
    'src/Example.jsx:4 loading；请用 <LoadingState>',
  ]);
});

test('直接写的模板插值、分支和正文报命中片段所在的行', () => {
  const source = [
    'const body = <p>',
    '   ',
    '  正在读取正文…',
    '</p>;',
    'const branch = <p>{ready',
    '  ? "读取中…"',
    '  : "加载中…"',
    '}</p>;',
    'const inserted = <p>{`${',
    '  "正在读取"',
    '}设备…`}</p>;',
    'const quasi = <p>{`',
    '  正在${`加${"载"}`} 设备 ${name}`}</p>;',
    'const logical = <p>{(ready &&',
    '  "正在读"',
    ') || "读取中"}</p>;',
    'const later = <p>{`${""}',
    '  加载中`}</p>;',
    'const both = <p>{`${ready ? "正在读取" : "加载中"}设备…`}</p>;',
  ].join('\n');
  assert.deepEqual(violations(collect(['src/Example.jsx'], () => source)), [
    'src/Example.jsx:3,6,7,10,13,15,16,18,19 原生元素内直接写读中；请用 <LoadingState>',
  ]);
});

test('读中检查不猜插值变量，也不扫组件属性里的同形文本', () => {
  const source = [
    'const text = "正在读取";',
    'const variable = <p>{`${text}设备…`}</p>;',
    'const splitByVariable = <p>{`正在${text}读`}</p>;',
    'const afterVariable = <p>{`${text}${"加载中"}`}</p>;',
    'const notAtStart = <p>{`设备：${"正在读取"}`}</p>;',
    'const nonemptyFallback = <p>{`${(busy ? "可用" : "") || "设备"}加载中`}</p>;',
    'const attribute = <Panel loadingText={`${"正在读取"}设备…`} />;',
  ].join('\n');
  assert.deepEqual(violations(collect(['mobile/Example.jsx'], () => source)), []);
});

test('JSX 规则扫不出时直接红', () => {
  assert.throws(() => occurrences('src/Broken.jsx', () => 'const x = <p'), /src\/Broken\.jsx：规则扫描读坏/);
});
