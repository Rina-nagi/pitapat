import { readFileSync, readdirSync } from 'node:fs';
import { parseAst } from 'vite';

export const nativeButtonLedgers = Object.freeze(['test/fixtures/renderer-native-button-origin.tsv', 'test/fixtures/renderer-native-button-legacy.tsv']);
const renderer = new URL('../', import.meta.url), repo = new URL('../../../', import.meta.url);
const shared = new Set(['src/Button.jsx', 'src/IconButton.jsx', 'src/CloseButton.jsx', 'src/Switch.jsx', 'src/Dialog.jsx']);
const owners = new Set(['F3 侧栏终端和对话', 'F4 文件和手机', 'F5 看板', 'F6 别的单改完的那几份']);
const functions = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const blocks = new Set(['BlockStatement', 'CatchClause', 'ForStatement', 'ForInStatement', 'ForOfStatement', 'ClassDeclaration', 'ClassExpression', 'StaticBlock']);
export const readNativeFile = file => new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(new URL(file, nativeButtonLedgers.includes(file) ? repo : renderer)));

export function* nativeButtonFiles(directory = '') {
  for (const dir of directory ? [directory] : ['src', 'mobile']) for (const entry of readdirSync(new URL(`${dir}/`, renderer), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) yield* nativeButtonFiles(file);
    else if (file.endsWith('.jsx') && !shared.has(file)) yield file;
  }
}

function* names(pattern) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') yield pattern.name;
  if (pattern.type === 'RestElement') yield* names(pattern.argument);
  if (pattern.type === 'AssignmentPattern') yield* names(pattern.left);
  if (pattern.type === 'ArrayPattern') for (const item of pattern.elements) yield* names(item);
  if (pattern.type === 'ObjectPattern') for (const item of pattern.properties) yield* names(item.value ?? item.argument);
}

function importKind(source, specifier) {
  const imported = specifier.imported?.name ?? specifier.imported?.value;
  if (source === 'react') {
    if (imported === 'createElement') return 'createElement';
    if (['ImportDefaultSpecifier', 'ImportNamespaceSpecifier'].includes(specifier.type) || imported === 'default') return 'react';
  }
  if (/^react\/jsx(?:-dev)?-runtime$/.test(source)) {
    if (specifier.type === 'ImportNamespaceSpecifier') return 'runtime';
    if (['jsx', 'jsxs', 'jsxDEV'].includes(imported)) return 'jsx';
  }
  return null;
}

function* scoped(node, scope = { names: new Map() }, functionScope = scope) {
  if (!node?.type) return;
  if (['FunctionDeclaration', 'ClassDeclaration'].includes(node.type) && node.id) scope.names.set(node.id.name, null);
  if (functions.has(node.type)) {
    scope = { names: new Map(), parent: scope };
    if (node.id) scope.names.set(node.id.name, null);
    for (const parameter of node.params) for (const name of names(parameter)) scope.names.set(name, null);
    yield { node, scope };
    for (const parameter of node.params) yield* scoped(parameter, scope, scope);
    const bodyScope = { names: new Map(), parent: scope, parameters: scope };
    yield* scoped(node.body, bodyScope, bodyScope);
    return;
  }
  if (node.type === 'SwitchStatement') {
    yield { node, scope };
    yield* scoped(node.discriminant, scope, functionScope);
    const caseScope = { names: new Map(), parent: scope };
    for (const branch of node.cases) yield* scoped(branch, caseScope, functionScope);
    return;
  }
  if (blocks.has(node.type)) scope = { names: new Map(), parent: scope };
  if (node.type === 'ClassExpression' && node.id) scope.names.set(node.id.name, null);
  if (node.type === 'CatchClause') for (const name of names(node.param)) scope.names.set(name, null);
  if (node.type === 'ImportDeclaration') for (const specifier of node.specifiers) scope.names.set(specifier.local.name, importKind(node.source.value, specifier));
  if (node.type === 'VariableDeclaration') for (const declaration of node.declarations) {
    const owner = node.kind === 'var' ? functionScope : scope;
    for (const name of names(declaration.id)) owner.names.set(name, null);
  }
  yield { node, scope };
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const child of value) yield* scoped(child, scope, functionScope);
    else if (value?.type) yield* scoped(value, scope, functionScope);
  }
}

function bindingScope(identifier, scope) {
  if (identifier.type !== 'Identifier' && identifier.type !== 'JSXIdentifier') return null;
  for (let current = scope; current; current = current.parent) if (current.names.has(identifier.name)) return current;
  return null;
}

function binding(identifier, scope) {
  return bindingScope(identifier, scope)?.names.get(identifier.name);
}

function buttonValues(nodes) {
  const values = new Map();
  function add(pattern, value, scope, valueScope) {
    if (!value) return;
    for (const name of names(pattern)) {
      const owner = bindingScope({ type: 'Identifier', name }, scope);
      if (!owner) continue;
      if (!values.has(owner)) values.set(owner, new Map());
      const bindings = values.get(owner);
      if (!bindings.has(name)) bindings.set(name, []);
      bindings.get(name).push({ value, scope: valueScope });
    }
  }
  for (const { node, scope } of nodes) {
    if (node.type === 'VariableDeclarator') {
      add(node.id, node.init, scope, scope);
      for (const name of names(node.id)) {
        const identifier = { type: 'Identifier', name }, owner = bindingScope(identifier, scope);
        if (owner?.parameters?.names.has(name)) add(identifier, identifier, owner, owner.parameters);
      }
    }
    if (node.type === 'AssignmentPattern' || node.type === 'AssignmentExpression') add(node.left, node.right, scope, scope);
  }
  function possible(node, scope, seen = new Set()) {
    if (!node?.type) return false;
    if (node.type === 'Literal') return node.value === 'button';
    if (node.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked === 'button';
    if (['Identifier', 'JSXIdentifier'].includes(node.type)) {
      const entries = values.get(bindingScope(node, scope))?.get(node.name);
      if (!entries || seen.has(entries)) return false;
      seen.add(entries);
      return entries.some(entry => possible(entry.value, entry.scope, seen));
    }
    if (functions.has(node.type) || ['ClassExpression', 'ClassDeclaration'].includes(node.type)) return false;
    if (node.type === 'ConditionalExpression') return possible(node.consequent, scope, seen) || possible(node.alternate, scope, seen);
    if (node.type === 'LogicalExpression') return (node.operator !== '&&' && possible(node.left, scope, seen)) || possible(node.right, scope, seen);
    if (node.type === 'SequenceExpression') return possible(node.expressions.at(-1), scope, seen);
    if (node.type === 'AssignmentExpression' || node.type === 'AssignmentPattern') return possible(node.right, scope, seen);
    return Object.values(node).some(value => Array.isArray(value)
      ? value.some(child => possible(child, scope, seen)) : value?.type && possible(value, scope, seen));
  }
  return possible;
}

const ignoredAttribute = name => /^(?:type|role)$|^(?:data-|aria-)/.test(name ?? '');
function buttonAttribute(node, possible, scope) {
  if (node?.type === 'JSXOpeningElement') return node.attributes.some(attribute => attribute.type === 'JSXAttribute'
    && !ignoredAttribute(attribute.name.name) && possible(attribute.value?.expression ?? attribute.value, scope));
  return node?.type === 'ObjectExpression' && node.properties.some(property => property.type === 'Property'
    && !ignoredAttribute(propertyName(property)) && possible(property.value, scope));
}

const propertyName = node => node.computed || node.key?.type === 'Literal' ? node.key?.value : node.key?.name;
function reactFactory(callee, scope) {
  if (callee.type === 'Identifier') return ['createElement', 'jsx'].includes(binding(callee, scope));
  if (callee.type !== 'MemberExpression') return false;
  const property = callee.computed ? callee.property.value : callee.property.name;
  const owner = binding(callee.object, scope);
  return owner === 'react' && property === 'createElement' || owner === 'runtime' && ['jsx', 'jsxs', 'jsxDEV'].includes(property);
}

function classIdentifier(value, source) {
  if (!value) return '-';
  if (value.type === 'Literal' && typeof value.value === 'string') return value.value;
  if (value.type === 'JSXExpressionContainer') return source.slice(value.start + 1, value.end - 1).replace(/\s+/g, ' ').trim();
  if (value.type === 'Property') {
    if (value.value.type === 'Literal' && typeof value.value.value === 'string') return value.value.value;
    if (!value.shorthand) return source.slice(value.key.end, value.end).replace(/^(?:\s|\]|\/\*[\s\S]*?\*\/|\/\/[^\n]*(?:\n|$))*:/, '').replace(/\s+/g, ' ').trim();
    value = value.value;
  }
  return source.slice(value.start, value.end).replace(/\s+/g, ' ').trim();
}

export function nativeButtonOccurrences(file, load = readNativeFile) {
  if (shared.has(file)) return [];
  try {
    const source = load(file), nodes = [...scoped(parseAst(source, { jsx: true }))], possible = buttonValues(nodes), found = [];
    for (const { node, scope } of nodes) {
      let item;
      const tag = node.type === 'JSXOpeningElement' ? node.name : null;
      const component = tag?.type === 'JSXMemberExpression' || tag?.type === 'JSXIdentifier' && !/^[a-z]|-/.test(tag.name);
      if (tag && (tag.type === 'JSXIdentifier' && tag.name === 'button'
        || component && (tag.type === 'JSXIdentifier' && possible(tag, scope) || buttonAttribute(node, possible, scope)))) {
        const value = node.attributes.findLast(attribute => attribute.type === 'JSXAttribute' && attribute.name.name === 'className')?.value;
        item = classIdentifier(value, source);
      } else if (node.type === 'CallExpression' && reactFactory(node.callee, scope)
        && (possible(node.arguments[0], scope) || buttonAttribute(node.arguments[1], possible, scope))) {
        const props = node.arguments[1];
        item = classIdentifier(props?.type === 'ObjectExpression' ? props.properties.findLast(property => propertyName(property) === 'className') : null, source);
      } else continue;
      found.push({ item, line: source.slice(0, node.start).split('\n').length });
    }
    return found;
  } catch (error) { throw Error(`${file}：原生 button 扫描读坏：${error.message}`, { cause: error }); }
}

export function collectNativeButtons(files = [...nativeButtonFiles()], load = readNativeFile) {
  const result = new Map();
  for (const file of files) for (const { item, line } of nativeButtonOccurrences(file, load)) {
    const key = `${file}\t${item}`;
    if (!result.has(key)) result.set(key, []);
    result.get(key).push(line);
  }
  return result;
}

function readLedger(file, load, origin) {
  try {
    const text = load(file).replaceAll('\r\n', '\n').replace(/\n$/, ''), entries = new Map();
    for (const [index, row] of (text ? text.split('\n') : []).entries()) {
      const fields = row.split('\t'), [source, item, count, owner] = fields, key = `${source}\t${item}`;
      if (fields.length !== (origin ? 4 : 3) || !/^(?:src|mobile)\/(?:[^/\t\r\n]+\/)*[^/\t\r\n]+\.jsx$/.test(source) || source.split('/').some(part => part === '.' || part === '..') || shared.has(source) || !/^[1-9]\d*$/.test(count) || !Number.isSafeInteger(Number(count)) || entries.has(key) || origin && !owners.has(owner) && !/^接不住：\S.*$/.test(owner)) throw Error(`第 ${index + 1} 行不是有效的唯一旧账`);
      if (origin && Number(count) > (origin.get(key) ?? 0)) throw Error(`第 ${index + 1} 行超出起点账：${key}；旧账只许删不许加`);
      entries.set(key, Number(count));
    }
    return entries;
  } catch (error) { throw Error(`${file} 旧账读坏：${error.message}`, { cause: error }); }
}

export function readNativeButtonLedgers(load = readNativeFile) {
  return readLedger(nativeButtonLedgers[1], load, readLedger(nativeButtonLedgers[0], load));
}

export function readButtonVariants(load = readNativeFile) {
  const source = load('src/Button.jsx'), ast = parseAst(source, { jsx: true });
  const declaration = [...scoped(ast)].find(({ node }) => node.type === 'VariableDeclarator' && node.id.name === 'buttonVariants')?.node;
  const array = declaration?.init?.type === 'CallExpression' ? declaration.init.arguments[0] : declaration?.init;
  if (array?.type !== 'ArrayExpression' || !array.elements.length || array.elements.some(value => value.type !== 'Literal' || typeof value.value !== 'string') || new Set(array.elements.map(value => value.value)).size !== array.elements.length) throw Error('src/Button.jsx buttonVariants 读坏');
  return array.elements.map(value => value.value);
}

export function checkNativeButtons(load = readNativeFile, files = [...nativeButtonFiles()]) {
  const allowed = readNativeButtonLedgers(load), variants = readButtonVariants(load), actual = collectNativeButtons(files, load), issues = [];
  for (const key of new Set([...actual.keys(), ...allowed.keys()])) {
    const [file, item] = key.split('\t'), lines = actual.get(key) ?? [], count = allowed.get(key) ?? 0;
    if (lines.length > count) issues.push(`${file}:${lines.join(',')} 原生 button：请用 Button（variant 取 ${variants.join(' / ')}）、IconButton 或 TabList；关闭键用 CloseButton；确实接不住记进旧账写为什么；${item}（实际 ${lines.length} / 旧账 ${count}）`);
    if (lines.length < count) issues.push(`${file} ${item}：旧账多了，删掉或减次数（实际 ${lines.length} / 旧账 ${count}）`);
  }
  return issues;
}
