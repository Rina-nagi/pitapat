const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire, SourceMap } = require('node:module');
const path = require('node:path');
const test = require('node:test');

const repo = path.join(__dirname, '..');
const root = path.join(repo, 'desktop/renderer');
const desktop = createRequire(path.join(root, '../package.json'));
const { transformSync } = desktop('esbuild');
const { parseAst } = desktop('rollup/parseAst');
const exceptionsFile = 'test/fixtures/renderer-scroll-follow-exceptions.tsv';
const shared = 'src/scrollFollow.js';
const approver = 'architect', expiry = '不到期';
const limits = { rows: 1, occurrences: 1 };
const sourcePattern = /^(src|mobile)\/(?:[\w.-]+\/)*[\w.-]+\.(?:jsx?|mjs|cjs|tsx?)$/;
const read = file => new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));

function* sources(dir) {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) yield* sources(file);
    else if (sourcePattern.test(file) && file !== shared) yield file;
  }
}

function exceptionRows(text) {
  const rows = new Map(), body = text.replaceAll('\r\n', '\n').replace(/\n$/, '');
  for (const [index, row] of (body ? body.split('\n') : []).entries()) {
    const [file, count, reason, who, until, ...extra] = row.split('\t');
    if (!sourcePattern.test(file) || file === shared || !/^[1-9]\d*$/.test(count) || !Number.isSafeInteger(Number(count)) || !reason?.trim() || who !== approver || until !== expiry || extra.length || rows.has(file)) {
      throw Error(`${exceptionsFile}:${index + 1} 例外表读坏`);
    }
    rows.set(file, Number(count));
  }
  assert.equal(rows.size, limits.rows, `${exceptionsFile} 例外行数必须等于上限`);
  assert.equal([...rows.values()].reduce((sum, count) => sum + count, 0), limits.occurrences, `${exceptionsFile} 例外次数必须等于上限`);
  return rows;
}

const functions = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const blocks = new Set(['BlockStatement', 'CatchClause', 'SwitchStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'ClassDeclaration', 'ClassExpression']);
const children = node => Object.values(node ?? {}).flat().filter(child => child?.type);
const binding = (scope, name) => scope?.names.has(name) ? scope.names.get(name) : scope?.parent ? binding(scope.parent, name) : null;

function bind(pattern, scope, initializer = null) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') scope.names.set(pattern.name, initializer);
  else if (pattern.type === 'RestElement') bind(pattern.argument, scope);
  else if (pattern.type === 'AssignmentPattern') bind(pattern.left, scope, initializer);
  else if (pattern.type === 'ArrayPattern') for (const item of pattern.elements) bind(item, scope);
  else if (pattern.type === 'ObjectPattern') for (const prop of pattern.properties) {
    const source = initializer && prop.type === 'Property' ? {
      node: { type: 'MemberExpression', property: prop.key, computed: prop.computed }, scope: initializer.scope,
    } : null;
    bind(prop.value ?? prop.argument, scope, source);
  }
}

function* scoped(node, scope, fn = scope) {
  if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') bind(node.id, scope);
  if (functions.has(node.type)) {
    scope = fn = { names: new Map(), parent: scope };
    bind(node.id, scope);
    for (const param of node.params) bind(param, scope);
  } else if (blocks.has(node.type)) scope = { names: new Map(), parent: scope };
  if (node.type === 'CatchClause') bind(node.param, scope);
  if (node.type === 'ImportDeclaration') for (const specifier of node.specifiers) bind(specifier.local, scope);
  if (node.type === 'VariableDeclaration') for (const declaration of node.declarations) {
    const target = node.kind === 'var' ? fn : scope;
    bind(declaration.id, target, declaration.init && { node: declaration.init, scope });
  }
  yield { node, scope };
  for (const child of children(node)) yield* scoped(child, scope, fn);
}

function* resolve(node, scope, seen = new Set()) {
  if (!node || seen.has(node)) return;
  const next = new Set([...seen, node]);
  if (node.type === 'Identifier') {
    const found = binding(scope, node.name);
    if (found) yield* resolve(found.node, found.scope, next);
  } else if (node.type === 'ConditionalExpression' || node.type === 'LogicalExpression') {
    for (const child of node.type === 'ConditionalExpression' ? [node.consequent, node.alternate] : [node.left, node.right]) yield* resolve(child, scope, next);
  } else yield { node, scope, seen: next };
}

function named(key, computed, name, scope) {
  if (!computed) return (key?.name ?? key?.value) === name;
  return [...resolve(key, scope)].some(({ node }) => node.value === name || node.type === 'TemplateLiteral' && !node.expressions.length && node.quasis[0].value.cooked === name);
}

function hasHeight(node, scope, seen) {
  if (!node || seen?.has(node)) return false;
  const next = new Set([...(seen ?? []), node]);
  if (node.type === 'Identifier') {
    const found = binding(scope, node.name);
    return !!found && hasHeight(found.node, found.scope, next);
  }
  return node.type === 'MemberExpression' && named(node.property, node.computed, 'scrollHeight', scope) ||
    !functions.has(node.type) && children(node).some(child => hasHeight(child, scope, next));
}

function hasHeightTop(node, scope, seen) {
  return [...resolve(node, scope, seen)].some(({ node: value, scope: context, seen: next }) => value.type === 'ObjectExpression' && value.properties.some(prop =>
    prop.type === 'SpreadElement' ? hasHeightTop(prop.argument, context, next) : named(prop.key, prop.computed, 'top', context) && hasHeight(prop.value, context)));
}

function isBottomWrite(node, scope) {
  if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression') {
    return named(node.left.property, node.left.computed, 'scrollTop', scope) && hasHeight(node.right, scope);
  }
  if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return false;
  return ['scroll', 'scrollTo'].some(method => named(node.callee.property, node.callee.computed, method, scope)) && hasHeightTop(node.arguments[0], scope);
}

function violations(text, file) {
  const loader = file.endsWith('.tsx') ? 'tsx' : file.endsWith('.ts') ? 'ts' : 'jsx';
  const { code, map } = transformSync(text, { sourcefile: file, loader, sourcemap: 'external' });
  const sourceMap = new SourceMap(JSON.parse(map));
  const findings = [];
  for (const { node, scope } of [...scoped(parseAst(code), { names: new Map() })]) {
    if (!isBottomWrite(node, scope)) continue;
    const location = code.slice(0, node.start).split('\n');
    const line = sourceMap.findEntry(location.length - 1, location.at(-1).length).originalLine;
    assert.ok(Number.isInteger(line), `${file} 无法定位贴底写入`);
    findings.push(`${file}:${line + 1} 请用 useScrollFollow`);
  }
  return findings;
}

test('renderer writes that stick to scrollHeight use useScrollFollow', () => {
  const rows = exceptionRows(read(path.join(repo, exceptionsFile))), problems = [];
  for (const file of [...sources('src'), ...sources('mobile')]) {
    const findings = violations(read(path.join(root, file)), file);
    const allowed = rows.get(file) ?? 0;
    if (findings.length > allowed) problems.push(...findings);
    if (findings.length < allowed) problems.push(`${file}：例外 ${allowed}，实际 ${findings.length}，请删失效例外并下调上限`);
    rows.delete(file);
  }
  for (const file of rows.keys()) problems.push(`${file}：找不到例外对应的文件`);
  assert.deepEqual(problems, []);
});

test('scroll gate recognizes aliased, computed, and conditional bottom writes at their use sites', () => {
  const code = [
    'const size = "scrollHeight", bottom = list[size];',
    'function f() { list["scrollTop"] = pin ? bottom : 0; }',
    'const place = { behavior: "smooth", top: bottom - 1 };',
    'list["scrollTo"]({ ...place });',
    'list.scroll(cond ? { left: 12 } : { ["top"]: list.scrollHeight });',
    'list.scrollTop = clamp ? list.scrollHeight : saved;',
    'list.scrollTop += list.scrollHeight - oldHeight;',
    'list.scrollTop = list.scrollHeight === 0 ? 0 : 5;',
    'function safe(bottom) { list.scrollTop = bottom; }',
    'list.scrollTo({ left: list.scrollHeight, top: saved });',
    'list.scrollTop = saved; input.style.height = `${input.scrollHeight}px`;',
    'const distance = list.scrollHeight - list.scrollTop;',
    '// list.scrollTop = list.scrollHeight;',
  ].join('\n');
  assert.deepEqual(violations(code, 'src/probe.jsx'), [2, 4, 5, 6, 7, 8].map(line => `src/probe.jsx:${line} 请用 useScrollFollow`));
});

test('scroll gate follows destructured scrollHeight aliases and reports only the actual writes', () => {
  const code = [
    'const { scrollHeight, clientHeight } = list;',
    'const key = "scrollHeight", { [key]: height = 0 } = list;',
    'const { scrollHeight: end } = list;',
    'list.scrollTop = scrollHeight;',
    'list.scrollTo({ top: end });',
    'list.scroll({ top: height });',
    'list.scrollTop = clientHeight;',
    'list.scrollTo({ top: clientHeight });',
    'function safe({ scrollHeight }) { list.scrollTop = scrollHeight; }',
  ].join('\n');
  assert.deepEqual(violations(code, 'src/probe.jsx'), [4, 5, 6].map(line => `src/probe.jsx:${line} 请用 useScrollFollow`));
});

test('scroll exceptions require a reason, the approver, the approved expiry, and both limits', () => {
  const row = `mobile/mobileInputLayout.js\t1\t光标\t${approver}\t${expiry}`;
  assert.doesNotThrow(() => exceptionRows(row));
  assert.throws(() => exceptionRows(''), /行数/);
  assert.throws(() => exceptionRows(row.replace('\t1\t', '\t2\t')), /次数/);
  assert.throws(() => exceptionRows(row.replace('光标', ' ')), /读坏/);
  assert.throws(() => exceptionRows(row.replace(approver, 'other')), /读坏/);
  assert.throws(() => exceptionRows(row.replace(expiry, '明天')), /读坏/);
});
