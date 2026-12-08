const { before } = require('node:test');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { METHODS } = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { loadParser, productFiles } = require('./code-length');

const ROOT = path.join(__dirname, '..');
const TABLE = 'src/lib/read-routes.tsv';
const TABLE_BEFORE_MOVE = 'test/fixtures/read-routes.tsv';
const LIST_PAGE = 'src/lib/list-page.js';
const COLUMNS = ['path', 'file', 'kind', 'basis', 'note'];
const KINDS = new Set(['paged', 'one', 'bounded', 'legacy']);
const LIMIT_CAP = 100;
const BASIS_PATTERN = /^(?:上限 ([1-9]\d*)(?: 裁决 ([1-9]\d*) (C-\d{3}))?|欠账 第([1-9]\d*)项)$/;
const WHOLE_READ_HOW = `确实要整份回：不超过 ${LIMIT_CAP} 条、以后不会涨的，依据写「上限 N」，备注写今天几条、怎么数的、为什么不会涨；`
  + `超过 ${LIMIT_CAP} 条要先在单上拿到一条裁决，依据写「上限 N 裁决 <单号的数字> C-xxx」；会涨的改成回一页、一条或有上限`;
const SCOPES = new Set(['BlockStatement', 'CatchClause', 'SwitchStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement']);
const EXTENSIONS = ['', '.js', '.cjs', '.mjs', '/index.js'];
const UNKNOWN = { kind: 'unknown' };
const UNPLACED = new Set(['unknown', 'export', 'module', 'param']);
const OTHER = { kind: null };
const FRESH = { kind: null, fresh: true };
const ROUTER = { kind: 'router' };
const NOT_ROUTER = new Set(['Literal', 'TemplateLiteral', 'ObjectExpression', 'ArrayExpression', 'ArrowFunctionExpression', 'FunctionExpression',
  'ClassExpression', 'NewExpression', 'BinaryExpression', 'UnaryExpression', 'UpdateExpression']);
const GET = new Set(['get', 'all']);
const VERBS = new Set([...METHODS.map(method => method.toLowerCase()), 'all']);
const CHAINED = new Set([...VERBS, 'use']);
const CALLABLE = new Set(['function', 'export', 'module']);
const FUNCTION_METHODS = new Set(['call', 'apply', 'bind']);
const FOLLOWED = new Set(['=', '||=', '&&=', '??=']);
const UNPLACED_HINT = '认不出调 .get 的是不是 express 路由。只认 express()、express.Router()、从 express 解构的 Router() 的结果，和往回一层的调用点传进来的这几样；改成这几种写法';
const say = {
  unregistered: (where, route) => `${where} 的 GET ${route} 没登记：回一页 / 一条 / 有上限 / 旧账，写进 read-routes.tsv`,
  unplaced: (where, route) => `${where} 的 GET ${route}：${UNPLACED_HINT}`,
  notLiteral: where => `${where} 的 GET 路径不是写死的、以 / 开头的字符串：门只认字面路径（带 :参数），改成字面路径`,
  methodUnknown: (where, route) => `${where}${route ? ` 的 ${route}` : ''}：认不出调的是不是 GET：方法名不是写死的字符串。`
    + "只认 .get、['get']、和 for…of 一个全是字符串的数组得到的名字（含 get 或 all 就算 GET）；改成这几种写法",
  detached: where => `${where}：express 路由的 GET 方法被单独拿出来了（.call、.bind、解构、赋值、当参数传），门认不出它挂了哪条路径；直接写 router.get('/…', …)`,
};
let parseAst;
let products;
let files;
before(async () => {
  parseAst = await loadParser(ROOT);
  products = new Set(productFiles(ROOT));
  files = [...products].filter(file => /^(src|bin)\/.*\.(?:js|cjs|mjs)$/.test(file));
});

function walk(node, scope, visit, parent) {
  if (!node?.type) return;
  const fn = /Function(?:Declaration|Expression)$/.test(node.type);
  const current = fn || SCOPES.has(node.type) ? { parent: scope, bindings: new Map(), fn } : scope;
  visit(node, current, parent);
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) child.forEach(item => walk(item, current, visit, node));
    else if (child?.type) walk(child, current, visit, node);
  }
}

function ownerOf(scope, name) {
  for (let current = scope; current; current = current.parent) {
    if (current.bindings.has(name)) return current;
  }
  return null;
}

const lookup = (scope, name) => ownerOf(scope, name)?.bindings.get(name) ?? null;

function text(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked;
  return undefined;
}

const memberName = node => node?.type === 'MemberExpression' ? (node.computed ? text(node.property) : node.property.name) : undefined;
const keyName = entry => entry.computed ? text(entry.key) : (entry.key.name ?? text(entry.key));
const requireSource = (node, scope) => node?.type === 'CallExpression' && node.callee.type === 'Identifier'
  && node.callee.name === 'require' && !ownerOf(scope, 'require') ? text(node.arguments[0]) : undefined;
const isFunction = node => /Function(?:Declaration|Expression)$/.test(node?.type);
const isModuleExports = node => node?.type === 'MemberExpression' && node.object.type === 'Identifier'
  && node.object.name === 'module' && memberName(node) === 'exports';
const strings = names => ({ kind: null, names: [...new Set(names)].sort() });
const stringsIn = node => node?.type === 'ArrayExpression' && node.elements.length && node.elements.every(item => text(item) !== undefined)
  ? strings(node.elements.map(text)) : UNKNOWN;

function resolveModule(file, spec, known) {
  if (!spec.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
  return EXTENSIONS.map(ext => base + ext).find(candidate => known.has(candidate)) ?? null;
}

function valueOf(node, scope, resolve) {
  if (!node) return null;
  if (node.type === 'Identifier') return lookup(scope, node.name);
  if (node.type === 'AwaitExpression') return valueOf(node.argument, scope, resolve);
  if (text(node) !== undefined) return strings([text(node)]);
  const source = requireSource(node, scope);
  if (source === 'express') return { kind: 'express' };
  if (source !== undefined) {
    const target = resolve(source);
    return target ? { kind: 'module', target } : OTHER;
  }
  if (isFunction(node)) return { kind: 'function', fn: node };
  if (node.type === 'NewExpression') {
    const made = valueOf(node.callee, scope, resolve);
    if (made?.kind === 'express' || made?.kind === 'factory') return ROUTER;
    return ['module', 'export'].includes(made?.kind) ? { kind: 'instance', target: made.target } : null;
  }
  if (node.type === 'MemberExpression') {
    const object = valueOf(node.object, scope, resolve);
    const name = memberName(node);
    if (object?.kind === 'express' && name === 'Router') return { kind: 'factory' };
    if (object?.kind === 'module' && name) return { kind: 'export', target: object.target, name };
    if (object?.kind === 'param' && object.prop === null && name) return { ...object, prop: name };
    return null;
  }
  if (node.type === 'CallExpression') return callValue(node, scope, resolve);
  return null;
}

const objectValue = (node, scope, resolve) => valueOf(node, scope, resolve)
  ?? (node.type === 'ThisExpression' || NOT_ROUTER.has(node.type) ? OTHER : UNKNOWN);

function namesOf(node, scope, resolve) {
  const value = valueOf(node, scope, resolve);
  return value?.kind === null && value.names ? value.names : null;
}

function pathOf(node, scope, resolve) {
  const names = namesOf(node, scope, resolve);
  return names?.length === 1 ? names[0] : undefined;
}

const methodNames = (member, scope, resolve) => member.computed ? namesOf(member.property, scope, resolve)
  : [member.property.type === 'PrivateIdentifier' ? `#${member.property.name}` : member.property.name];

function callValue(node, scope, resolve) {
  const callee = valueOf(node.callee, scope, resolve);
  if (callee?.kind === 'express' || callee?.kind === 'factory') return ROUTER;
  if (node.callee.type !== 'MemberExpression') return null;
  const names = methodNames(node.callee, scope, resolve);
  if (!names) return null;
  const object = objectValue(node.callee.object, scope, resolve);
  if (object.kind === 'route') return names.every(name => VERBS.has(name)) ? object : null;
  if (names.length === 1 && names[0] === 'route') return { kind: 'route', path: pathOf(node.arguments[0], scope, resolve) ?? null, on: object };
  return ['router', 'param'].includes(object.kind) && names.every(name => CHAINED.has(name)) ? object : null;
}

function declare(node, scope, value) {
  if (!node) return;
  if (node.type === 'Identifier') scope.bindings.set(node.name, { ...value });
  else if (node.type === 'AssignmentPattern') declare(node.left, scope, value);
  else if (node.type === 'RestElement') declare(node.argument, scope, value);
  else if (node.type === 'ObjectPattern') node.properties.forEach(entry => declare(entry.value || entry.argument, scope, value));
  else if (node.type === 'ArrayPattern') node.elements.forEach(element => declare(element, scope, value));
}

function bindParams(fn, scope) {
  fn.params.forEach((param, index) => {
    const defaulted = param.type === 'AssignmentPattern';
    const node = defaulted ? param.left : param;
    const own = prop => ({ kind: 'param', fn, index, prop: defaulted ? undefined : prop });
    if (node.type === 'Identifier') return declare(node, scope, own(null));
    if (node.type !== 'ObjectPattern') return declare(node, scope, { kind: 'param', fn, index });
    for (const entry of node.properties) {
      if (entry.type === 'Property' && entry.value.type === 'Identifier') declare(entry.value, scope, own(keyName(entry)));
      else declare(entry.value || entry.argument, scope, { kind: 'param', fn, index });
    }
  });
}

const sameNames = (a = null, b = null) => a === b || (!!a && !!b && a.length === b.length && a.every((name, index) => name === b[index]));
const sameValue = (a, b) => a === b || (!!a && !!b && ['kind', 'target', 'name', 'fn', 'index', 'prop', 'path', 'fresh'].every(key => a[key] === b[key])
  && sameNames(a.names, b.names) && sameValue(a.on, b.on));

function merge(a, b) {
  if (a.fresh || sameValue(a, b)) return b;
  if (a.kind === 'router' || b.kind === 'router') return ROUTER;
  if (a.kind === 'unknown' || b.kind === 'unknown') return UNKNOWN;
  if (a.kind === null && b.kind === null) return a.names && b.names ? strings([...a.names, ...b.names]) : OTHER;
  if (a.kind === null) return b;
  return b.kind === null ? a : UNKNOWN;
}

function assign(scope, name, value) {
  const owner = ownerOf(scope, name);
  if (!owner) return false;
  const merged = merge(owner.bindings.get(name), value);
  if (sameValue(owner.bindings.get(name), merged)) return false;
  owner.bindings.set(name, merged);
  return true;
}

const patternTargets = node => !node ? [] : node.type === 'Identifier' ? [node]
  : node.type === 'AssignmentPattern' ? patternTargets(node.left)
    : node.type === 'RestElement' ? patternTargets(node.argument)
      : node.type === 'ObjectPattern' ? node.properties.flatMap(entry => patternTargets(entry.value || entry.argument))
        : node.type === 'ArrayPattern' ? node.elements.flatMap(patternTargets) : [];

function picked(value, name) {
  if (value?.kind === 'express' && name === 'Router') return { kind: 'factory' };
  if (value?.kind === 'module' && name) return { kind: 'export', target: value.target, name };
  if (value?.kind === 'param' && value.prop === null && name) return { ...value, prop: name };
  return UNKNOWN;
}

function settle({ id, init, preset, scope }, resolve) {
  const value = init && valueOf(init, scope, resolve);
  if (id.type === 'Identifier') return assign(scope, id.name, preset ?? value ?? (NOT_ROUTER.has(init?.type) ? OTHER : UNKNOWN));
  if (id.type !== 'ObjectPattern') return patternTargets(id).map(node => assign(scope, node.name, UNKNOWN)).some(Boolean);
  let changed = false;
  for (const entry of id.properties) {
    const local = entry.type === 'Property' && (entry.value.type === 'AssignmentPattern' ? entry.value.left : entry.value);
    const found = local?.type === 'Identifier' ? [[local.name, picked(value, keyName(entry))]]
      : patternTargets(entry.value || entry.argument).map(node => [node.name, UNKNOWN]);
    for (const [name, picks] of found) changed = assign(scope, name, picks) || changed;
  }
  return changed;
}

function bindFile(ast, resolve) {
  const contexts = [];
  const waiting = [];
  const loops = new Map();
  const targets = new Set();
  const parents = new Map();
  const target = node => patternTargets(node).forEach(item => targets.add(item));
  walk(ast, { bindings: new Map(), fn: true }, (node, scope, parent) => {
    contexts.push({ node, scope, parent });
    parents.set(node, parent);
    if (node.type === 'AssignmentExpression') {
      target(node.left);
      if (FOLLOWED.has(node.operator)) waiting.push({ id: node.left, init: node.right, scope });
      else if (node.left.type === 'Identifier') waiting.push({ id: node.left, preset: OTHER, scope });
    }
    if (['ForOfStatement', 'ForInStatement'].includes(node.type)) {
      const preset = node.type === 'ForOfStatement' ? stringsIn(node.right) : UNKNOWN;
      if (node.left.type === 'VariableDeclaration') loops.set(node.left, preset);
      else {
        target(node.left);
        waiting.push({ id: node.left, preset, scope });
      }
    }
    if (node.params) {
      bindParams(node, scope);
      node.params.forEach(target);
    }
    if ((isFunction(node) || /^Class/.test(node.type)) && node.id) targets.add(node.id);
    if (node.type === 'FunctionDeclaration' && node.id) scope.parent.bindings.set(node.id.name, { kind: 'function', fn: node });
    if (node.type === 'FunctionExpression' && node.id) scope.bindings.set(node.id.name, { kind: 'function', fn: node });
    if (node.type === 'CatchClause' && node.param) {
      declare(node.param, scope, OTHER);
      target(node.param);
    }
    if (node.type === 'ClassDeclaration' && node.id) declare(node.id, scope, OTHER);
    if (node.type !== 'VariableDeclarator') return;
    target(node.id);
    let owner = scope;
    if (parent.kind === 'var') while (!owner.fn) owner = owner.parent;
    declare(node.id, owner, FRESH);
    if (node.init) waiting.push({ id: node.id, init: node.init, scope });
    else if (loops.has(parent)) waiting.push({ id: node.id, preset: loops.get(parent), scope });
  });
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of waiting) changed = settle(item, resolve) || changed;
  }
  return { contexts, targets, parents };
}

function functionOf(node, scope) {
  if (isFunction(node)) return node;
  return node?.type === 'Identifier' ? lookup(scope, node.name)?.fn ?? null : null;
}

function collectExports(node, scope, exported) {
  const { left, right } = node;
  if (isModuleExports(left) && right.type === 'ObjectExpression') {
    for (const entry of right.properties) if (entry.type === 'Property') exported.set(keyName(entry), functionOf(entry.value, scope));
  } else if (isModuleExports(left)) {
    exported.set('', functionOf(right, scope));
  } else if (isModuleExports(left.object) || (left.object?.type === 'Identifier' && left.object.name === 'exports')) {
    exported.set(memberName(left), functionOf(right, scope));
  }
}

function topLevelNames(ast) {
  const names = new Set();
  const collect = node => {
    if (node?.type === 'Identifier') names.add(node.name);
    else if (node?.type === 'AssignmentPattern') collect(node.left);
    else if (node?.type === 'RestElement') collect(node.argument);
    else if (node?.type === 'ObjectPattern') node.properties.forEach(entry => collect(entry.value || entry.argument));
    else if (node?.type === 'ArrayPattern') node.elements.forEach(collect);
  };
  for (const statement of ast.body) {
    if (statement.type === 'VariableDeclaration') statement.declarations.forEach(declarator => collect(declarator.id));
    if (['FunctionDeclaration', 'ClassDeclaration'].includes(statement.type) && statement.id) names.add(statement.id.name);
    const assigned = statement.type === 'ExpressionStatement' ? statement.expression : null;
    if (assigned?.type === 'AssignmentExpression' && isModuleExports(assigned.left) && assigned.right.id) names.add(assigned.right.id.name);
  }
  return names;
}

const isName = (node, parent) => (parent?.type === 'MemberExpression' && parent.property === node && !parent.computed)
  || (['Property', 'MethodDefinition', 'PropertyDefinition'].includes(parent?.type) && parent.key === node && !parent.computed && parent.value !== node)
  || ['LabeledStatement', 'BreakStatement', 'ContinueStatement'].includes(parent?.type);
const exportTarget = node => node?.type === 'MemberExpression' && (isModuleExports(node) || isModuleExports(node.object)
  || (node.object.type === 'Identifier' && node.object.name === 'exports'));

function knownUse(node, parent, value, scope, parents) {
  if ((parent.type === 'CallExpression' && parent.callee === node) || parent.type === 'ExpressionStatement') return true;
  if (value.kind === 'module' && parent.type === 'MemberExpression' && parent.object === node) {
    return memberName(parent) !== undefined && !FUNCTION_METHODS.has(memberName(parent));
  }
  const alias = parent.type === 'VariableDeclarator' && parent.init === node ? parent.id
    : parent.type === 'AssignmentExpression' && parent.operator === '=' && parent.right === node ? parent.left : null;
  if (alias?.type === 'Identifier') return sameValue(lookup(scope, alias.name), value);
  if (alias?.type === 'ObjectPattern' && value.kind === 'module') {
    return alias.properties.every(entry => {
      const local = entry.type === 'Property' && (entry.value.type === 'AssignmentPattern' ? entry.value.left : entry.value);
      return local?.type === 'Identifier' && keyName(entry) !== undefined && sameValue(lookup(scope, local.name), picked(value, keyName(entry)));
    });
  }
  if (exportTarget(alias)) return value.kind === 'function';
  const holder = parent.type === 'Property' && parent.value === node && parent.kind === 'init' && !parent.computed
    && parents.get(parents.get(parent));
  return holder?.type === 'AssignmentExpression' && isModuleExports(holder.left) && value.kind === 'function';
}

function noteEscape(node, scope, parent, { targets, parents, resolve, escaped }) {
  if (isFunction(node) && /^Export/.test(parent?.type ?? '')) escaped.fns.add(node);
  let value = null;
  if (node.type === 'Identifier') value = targets.has(node) || isName(node, parent) ? null : lookup(scope, node.name);
  else if (node.type === 'MemberExpression' || node.type === 'CallExpression') value = valueOf(node, scope, resolve);
  if (!CALLABLE.has(value?.kind) || knownUse(node, parent, value, scope, parents)) return;
  if (value.kind === 'function') escaped.fns.add(value.fn);
  else if (value.kind === 'export') escaped.exports.add(`${value.target}\t${value.name}`);
  else escaped.modules.add(value.target);
}

function siteOf(node, scope, resolve) {
  const names = methodNames(node.callee, scope, resolve);
  if (names && !names.some(name => GET.has(name))) return null;
  const object = objectValue(node.callee.object, scope, resolve);
  const route = object.kind === 'route' ? object : null;
  const target = route ? route.on : object;
  const routePath = route ? route.path : pathOf(node.arguments[0], scope, resolve);
  const literal = typeof routePath === 'string' && routePath.startsWith('/') ? routePath : null;
  const handled = route || node.arguments.length > 1 || node.arguments.some(arg => arg.type === 'SpreadElement');
  if (!literal && !(target.kind === 'param' || (handled && target.kind === 'router'))) return null;
  return { path: literal, start: node.start, object: target, method: names ? 'get' : null, handled };
}

const grabsGet = pattern => pattern?.type === 'ObjectPattern'
  && pattern.properties.some(entry => entry.type === 'Property' && (keyName(entry) === undefined || GET.has(keyName(entry))));

function detachedOf(node, scope, parent, resolve) {
  let holder = null;
  let loose = false;
  if (node.type === 'MemberExpression' && !(parent.type === 'CallExpression' && parent.callee === node)) {
    const names = methodNames(node, scope, resolve);
    loose = !names;
    if (!names || names.some(name => GET.has(name))) holder = node.object;
  } else if (node.type === 'VariableDeclarator' && grabsGet(node.id)) holder = node.init;
  else if (node.type === 'AssignmentExpression' && node.operator === '=' && grabsGet(node.left)) holder = node.right;
  const object = holder && objectValue(holder, scope, resolve);
  const target = object?.kind === 'route' ? object.on : object;
  if (target?.kind !== 'router' && !(target?.kind === 'param' && !loose)) return null;
  return { path: null, start: node.start, object: target, method: 'detached', handled: true };
}

function analyze(file, code, known) {
  const ast = parseAst(code);
  const resolve = spec => resolveModule(file, spec, known);
  const { contexts, targets, parents } = bindFile(ast, resolve);
  const escaped = { fns: new Set(), exports: new Set(), modules: new Set() };
  const result = { file, code, sites: [], calls: [], exports: new Map(), requires: new Set(), topLevel: topLevelNames(ast), escaped };
  for (const { node, scope, parent } of contexts) {
    if (node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression') collectExports(node, scope, result.exports);
    noteEscape(node, scope, parent, { targets, parents, resolve, escaped });
    const detached = parent && detachedOf(node, scope, parent, resolve);
    if (detached) result.sites.push(detached);
    node.params?.forEach((param, index) => {
      if (grabsGet(param)) result.sites.push({ path: null, start: param.start, object: { kind: 'param', fn: node, index, prop: null }, method: 'detached', handled: true });
    });
    if (node.type !== 'CallExpression') continue;
    const source = requireSource(node, scope);
    if (source !== undefined && resolve(source)) result.requires.add(resolve(source));
    const callee = valueOf(node.callee, scope, resolve);
    if (CALLABLE.has(callee?.kind)) result.calls.push({ node, scope, callee, resolve, file });
    const site = node.callee.type === 'MemberExpression' && siteOf(node, scope, resolve);
    if (site) result.sites.push(site);
  }
  return result;
}

const verdictOf = value => value.kind === 'router' || value.kind === 'route' ? value.kind : UNPLACED.has(value.kind) ? 'unknown' : 'other';

function propertyVerdict(object, prop, scope, resolve) {
  let proto = false;
  for (const item of [...object.properties].reverse()) {
    if (item.type === 'SpreadElement') {
      if (item.argument.type !== 'ObjectExpression') return 'unknown';
      const inner = propertyVerdict(item.argument, prop, scope, resolve);
      if (inner) return inner;
      continue;
    }
    const key = keyName(item);
    if (key === undefined) return 'unknown';
    if (key === '__proto__' && !item.computed && !item.shorthand && !item.method && item.kind === 'init') proto = true;
    else if (key === prop) return item.kind === 'init' ? verdictOf(objectValue(item.value, scope, resolve)) : 'unknown';
  }
  return proto ? 'unknown' : null;
}

function argumentVerdict(arg, prop, scope, resolve) {
  if (!arg || prop === undefined) return 'unknown';
  if (prop === null) return verdictOf(objectValue(arg, scope, resolve));
  if (arg.type !== 'ObjectExpression') return 'unknown';
  return propertyVerdict(arg, prop, scope, resolve) ?? 'other';
}

function viaCallers({ fn, index, prop }, callersOf, escaped) {
  const callers = callersOf.get(fn) ?? [];
  if (escaped.has(fn) || !callers.length) return 'unknown';
  const verdicts = callers.map(({ node, scope, resolve }) => node.arguments.slice(0, index + 1).some(arg => arg.type === 'SpreadElement')
    ? 'unknown' : argumentVerdict(node.arguments[index], prop, scope, resolve));
  return ['unknown', 'route', 'router'].find(verdict => verdicts.includes(verdict)) ?? 'other';
}

function injectedInto(file, calls) {
  const targets = new Set();
  for (const { node, scope, callee, resolve } of calls) {
    if (!['export', 'module'].includes(callee.kind) || callee.target !== file) continue;
    for (const arg of node.arguments) {
      const values = arg.type === 'ObjectExpression' ? arg.properties.filter(item => item.type === 'Property').map(item => item.value) : [arg];
      for (const value of values) {
        const made = valueOf(value, scope, resolve);
        if (['module', 'export', 'instance'].includes(made?.kind)) targets.add(made.target);
      }
    }
  }
  return targets;
}

function scan(root) {
  const known = new Set(files);
  const analyzed = new Map(files.map(file => [file, analyze(file, fs.readFileSync(path.join(root, file), 'utf8'), known)]));
  const calls = [...analyzed.values()].flatMap(entry => entry.calls);
  const exported = (target, name) => analyzed.get(target)?.exports.get(name);
  const callersOf = new Map();
  for (const call of calls) {
    const { kind, fn, target, name } = call.callee;
    const called = kind === 'function' ? fn : exported(target, kind === 'module' ? '' : name);
    if (called) callersOf.set(called, [...(callersOf.get(called) ?? []), call]);
  }
  const escaped = new Set();
  for (const entry of analyzed.values()) {
    entry.escaped.fns.forEach(fn => escaped.add(fn));
    for (const key of entry.escaped.exports) escaped.add(exported(...key.split('\t')));
    for (const target of entry.escaped.modules) analyzed.get(target)?.exports.forEach(fn => escaped.add(fn));
  }
  const pageNames = new Set(analyzed.get(LIST_PAGE)?.exports.keys() ?? []);
  const routes = [];
  const errors = [];
  const maybe = new Set();
  for (const entry of analyzed.values()) {
    for (const site of entry.sites) {
      const where = `${entry.file}:${entry.code.slice(0, site.start).split('\n').length}`;
      const verdict = site.object.kind === 'param' ? viaCallers(site.object, callersOf, escaped) : verdictOf(site.object);
      if (verdict === 'other' || (site.path === null && (verdict === 'unknown' || (verdict === 'router' && !site.handled)))) continue;
      if (site.path !== null && (verdict === 'unknown' || site.method === null)) maybe.add(`${entry.file}\t${site.path}`);
      if (site.method === 'detached') errors.push(say.detached(where));
      else if (site.method === null) errors.push(say.methodUnknown(where, site.path));
      else if (verdict === 'unknown') errors.push(say.unplaced(where, site.path));
      else if (site.path === null || verdict === 'route') errors.push(say.notLiteral(where));
      else routes.push({ file: entry.file, path: site.path, line: where.split(':').pop() });
    }
  }
  const pagers = new Set(calls.filter(({ callee }) => callee.kind === 'export' && callee.target === LIST_PAGE && pageNames.has(callee.name))
    .map(({ file }) => file));
  const linked = file => {
    const near = [file, ...injectedInto(file, calls)];
    return new Set([...near, ...near.flatMap(item => [...(analyzed.get(item)?.requires ?? [])])]);
  };
  const topLevelOf = file => analyzed.get(file)?.topLevel
    ?? (products.has(file) ? topLevelNames(parseAst(fs.readFileSync(path.join(root, file), 'utf8'))) : null);
  return { routes, errors, maybe, pagers, linked, topLevelOf };
}

function readTable(text) {
  const [header, ...lines] = text.trimEnd().split(/\r?\n/);
  assert.deepEqual(header.split('\t'), COLUMNS, `${TABLE} 第 1 行是表头：${COLUMNS.join(' ')}`);
  return lines.map((line, index) => {
    const [route, file, kind, basis = '', note = '', ...extra] = line.split('\t');
    return { line: index + 2, path: route, file, kind, basis, note, extra: extra.length };
  });
}

function basisErrors(row, where, { pagers, linked, topLevelOf }, registered) {
  if (row.kind === 'paged') {
    if (row.basis !== row.file && registered.get(`${row.basis}\t${row.path}`)?.kind === 'paged') return [];
    if (!pagers.has(row.basis)) return [`${where}：依据 ${row.basis} 没有按真实绑定调 ${LIST_PAGE} 导出的函数`];
    if (!linked(row.file).has(row.basis)) {
      return [`${where}：${row.file} 和传进它工厂的模块都没有 require 依据 ${row.basis}，${row.basis} 也没把 ${row.path} 登成 paged（转发）`];
    }
  }
  if (row.kind === 'bounded') {
    const [file, name] = row.basis.split(':');
    if (!topLevelOf(file)?.has(name)) return [`${where}：依据 ${row.basis} 找不到：${file} 顶层没有叫 ${name} 的常量或函数`];
  }
  return [];
}

function legacyBasis(row) {
  const match = row?.kind === 'legacy' ? BASIS_PATTERN.exec(row.basis) : null;
  if (!match) return null;
  if (match[4]) return { debt: Number(match[4]) };
  return { limit: Number(match[1]), ruling: match[2] ? `${match[2]} ${match[3]}` : null };
}

function legacyErrors(row, where) {
  const basis = legacyBasis(row);
  if (!basis) return [`${where}：legacy 的依据「${row.basis}」认不出。只认「上限 N」「上限 N 裁决 <单号的数字> C-xxx」「欠账 第N项」三种（欠账只给原来就整份回的旧行，新行不收）。${WHOLE_READ_HOW}`];
  if (basis.limit > LIMIT_CAP && !basis.ruling) return [`${where}：上限 ${basis.limit} 超过 ${LIMIT_CAP} 条，没带裁决。${WHOLE_READ_HOW}`];
  return [];
}

function forkErrors(registered, forkRows) {
  const then = new Map(forkRows.map(row => [`${row.file}\t${row.path}`, row]));
  const used = new Set(forkRows.map(legacyBasis).map(basis => basis?.ruling).filter(Boolean));
  const errors = [];
  for (const [key, row] of registered) {
    const basis = legacyBasis(row), before = then.get(key), where = `${TABLE} 第 ${row.line} 行`;
    if (basis?.debt && before?.kind !== 'legacy') {
      errors.push(`${where}：${row.file} 的 GET ${row.path} 是新欠账（和 origin/main 分叉那版${before ? `是 ${before.kind}` : '没有这行'}）。欠账只许还、不许新欠；${WHOLE_READ_HOW}`);
    }
    const old = legacyBasis(before)?.limit ?? 0;
    if (basis?.limit > LIMIT_CAP && basis.limit > old && used.has(basis.ruling)) {
      errors.push(`${where}：上限 ${old || '没写'} → ${basis.limit}，裁决「${basis.ruling}」分叉那版的表里已经用过；撑大上限要一条新的裁决`);
    }
  }
  return errors;
}

function check(found, rows, forkRows) {
  const errors = [...found.errors];
  const registered = new Map();
  for (const row of rows) {
    const where = `${TABLE} 第 ${row.line} 行`;
    if (row.extra || !row.path || !row.file || !KINDS.has(row.kind) || !row.note.trim()) {
      errors.push(`${where} 格式不对：五列是路径、所在文件、种类（paged / one / bounded / legacy）、依据、备注，备注必填`);
      continue;
    }
    const key = `${row.file}\t${row.path}`;
    if (registered.has(key)) {
      errors.push(`${where}：${row.file} 的 GET ${row.path} 登了两行（另一行是第 ${registered.get(key).line} 行）`);
      continue;
    }
    registered.set(key, row);
  }
  for (const row of registered.values()) errors.push(...basisErrors(row, `${TABLE} 第 ${row.line} 行`, found, registered));
  const present = new Set();
  for (const route of found.routes) {
    const key = `${route.file}\t${route.path}`;
    if (present.has(key)) continue;
    present.add(key);
    if (!registered.has(key)) errors.push(say.unregistered(`${route.file}:${route.line}`, route.path));
  }
  for (const key of found.maybe) present.add(key);
  for (const [key, row] of registered) {
    if (!present.has(key)) errors.push(`${TABLE} 第 ${row.line} 行：${row.file} 的 GET ${row.path} 源码里没有了，删掉这行`);
  }
  for (const row of registered.values()) {
    if (row.kind === 'legacy') errors.push(...legacyErrors(row, `${TABLE} 第 ${row.line} 行`));
  }
  if (forkRows) errors.push(...forkErrors(registered, forkRows));
  return errors;
}

const tableRows = () => readTable(fs.readFileSync(path.join(ROOT, TABLE), 'utf8'));

function forkRows(root = ROOT) {
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  try { git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main']); } catch { return null; }
  const base = git(['merge-base', 'HEAD', 'refs/remotes/origin/main']).trim();
  const at = [TABLE, TABLE_BEFORE_MOVE].find(file => git(['ls-tree', '--name-only', base, '--', file]).trim());
  return at ? readTable(git(['show', `${base}:${at}`])) : null;
}

function copySource(t) {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'read-routes-gate-'));
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }));
  for (const dir of ['src', 'bin', 'kit']) fs.cpSync(path.join(ROOT, dir), path.join(copy, dir), { recursive: true });
  return copy;
}

function edit(copy, file, change) {
  const target = path.join(copy, file);
  const before = fs.readFileSync(target, 'utf8');
  const after = change(before);
  assert.notEqual(after, before, `改 ${file} 没改到`);
  fs.writeFileSync(target, after);
}

function legacyFileWithRouter(copy) {
  const legacyFiles = new Set(tableRows().filter(row => row.kind === 'legacy').map(row => row.file));
  const file = [...legacyFiles].find(name => /const router = express\.Router\(\);\n/.test(fs.readFileSync(path.join(copy, name), 'utf8')));
  assert.ok(file, '要有一个带 legacy、用 const router = express.Router() 的路由文件');
  return file;
}

const afterRouter = addition => code => code.replace(/const router = express\.Router\(\);\n/, match => `${match}${addition}\n`);

function placeOf(copy, file) {
  const lines = fs.readFileSync(path.join(copy, file), 'utf8').split('\n');
  return needle => `${file}:${lines.findIndex(line => line.includes(needle)) + 1}`;
}

const at = (place, route) => [place(`'${route}'`), route];
const RESPOND = '(req, res) => res.json({})';






const FACTORY = 'src/routes/background-tasks.js';
const FACTORY_HEAD = 'module.exports = function backgroundTasks({ router, manager, agentBroadcast, insertDirectMessage }) {';
const FACTORY_CALL = "require('./background-tasks')({ router, manager, agentBroadcast, insertDirectMessage });";
const PLAIN_CALL = "require('./background-tasks')({ router: new Map(), manager, agentBroadcast, insertDirectMessage }); ";







const unlinked = (row, basis) => `${TABLE} 第 ${row.line} 行：${row.file} 和传进它工厂的模块都没有 require 依据 ${basis}，`
  + `${basis} 也没把 ${row.path} 登成 paged（转发）`;








module.exports = {
  assert,
  fs,
  os,
  path,
  ROOT,
  TABLE,
  TABLE_BEFORE_MOVE,
  LIST_PAGE,
  COLUMNS,
  KINDS,
  LIMIT_CAP,
  SCOPES,
  EXTENSIONS,
  UNKNOWN,
  UNPLACED,
  OTHER,
  FRESH,
  ROUTER,
  NOT_ROUTER,
  GET,
  VERBS,
  CHAINED,
  CALLABLE,
  FUNCTION_METHODS,
  FOLLOWED,
  UNPLACED_HINT,
  say,
  walk,
  ownerOf,
  lookup,
  text,
  memberName,
  keyName,
  requireSource,
  isFunction,
  isModuleExports,
  strings,
  stringsIn,
  resolveModule,
  valueOf,
  objectValue,
  namesOf,
  pathOf,
  methodNames,
  callValue,
  declare,
  bindParams,
  sameNames,
  sameValue,
  merge,
  assign,
  patternTargets,
  picked,
  settle,
  bindFile,
  functionOf,
  collectExports,
  topLevelNames,
  isName,
  exportTarget,
  knownUse,
  noteEscape,
  siteOf,
  grabsGet,
  detachedOf,
  analyze,
  verdictOf,
  propertyVerdict,
  argumentVerdict,
  viaCallers,
  injectedInto,
  scan,
  readTable,
  basisErrors,
  legacyBasis,
  legacyErrors,
  forkErrors,
  check,
  tableRows,
  forkRows,
  copySource,
  edit,
  legacyFileWithRouter,
  afterRouter,
  placeOf,
  at,
  RESPOND,
  FACTORY,
  FACTORY_HEAD,
  FACTORY_CALL,
  PLAIN_CALL,
  unlinked,
  get parseAst() { return parseAst; },
  get products() { return products; },
  get files() { return files; },
};
