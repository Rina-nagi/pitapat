const fs = require('node:fs');
const path = require('node:path');
const { RENDERER, rendererFiles, edgesOf, lineOf } = require('./renderer-import-graph.cjs');

const SCRIPT = /\.(?:js|jsx|mjs)$/;
const ID = '\u0002';
const ANY = '\u0000';
const MAX_ALTERNATIVES = 64;
const MAX_DEPTH = 8;
const MAX_PARTS = 1024;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const DESK_HEADER = 'method\tpath\treason';
const SKIP_KEYS = new Set(['type', 'start', 'end', 'loc', 'range']);

function reachableFiles(root, readers) {
  const files = rendererFiles(root);
  const next = new Map();
  for (const { from, to } of edgesOf(root, files, readers).edges) next.set(from, [...(next.get(from) || []), to]);
  const seen = new Set();
  const queue = files.filter(file => file.startsWith('mobile/') && SCRIPT.test(file));
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    queue.push(...(next.get(file) || []));
  }
  return [...seen].filter(file => SCRIPT.test(file)).sort();
}

function patternNames(node, out = []) {
  if (!node) return out;
  if (node.type === 'Identifier') out.push(node.name);
  else if (node.type === 'AssignmentPattern') patternNames(node.left, out);
  else if (node.type === 'RestElement') patternNames(node.argument, out);
  else if (node.type === 'ArrayPattern') for (const element of node.elements) patternNames(element, out);
  else if (node.type === 'ObjectPattern') for (const property of node.properties) patternNames(property.type === 'RestElement' ? property : property.value, out);
  return out;
}

const isFunction = node => ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type);

function hoistVars(node, scope) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const child of node) hoistVars(child, scope); return; }
  if (isFunction(node)) return;
  if (node.type === 'VariableDeclaration' && node.kind === 'var') {
    for (const declarator of node.declarations) for (const name of patternNames(declarator.id)) scope.vars.set(name, { kind: 'var', init: declarator.init, scope });
  }
  for (const [key, value] of Object.entries(node)) if (!SKIP_KEYS.has(key) && value && typeof value === 'object') hoistVars(value, scope);
}

function declareBlock(statements, scope) {
  for (const raw of statements) {
    const statement = (raw.type === 'ExportNamedDeclaration' || raw.type === 'ExportDefaultDeclaration') && raw.declaration ? raw.declaration : raw;
    if (statement.type === 'VariableDeclaration' && statement.kind !== 'var') {
      for (const declarator of statement.declarations) {
        const simple = declarator.id.type === 'Identifier';
        for (const name of patternNames(declarator.id)) scope.vars.set(name, { kind: statement.kind, init: simple ? declarator.init : null, scope });
      }
    } else if ((statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration') && statement.id) {
      scope.vars.set(statement.id.name, { kind: 'declaration', init: null, scope });
    } else if (statement.type === 'ImportDeclaration') {
      for (const specifier of statement.specifiers) scope.vars.set(specifier.local.name, { kind: 'import', init: null, scope });
    }
  }
}

function lookup(scope, name) {
  for (let at = scope; at; at = at.parent) if (at.vars.has(name)) return at.vars.get(name);
  return null;
}

const isText = node => node && ((node.type === 'Literal' && typeof node.value === 'string') || node.type === 'TemplateLiteral');
const textOf = node => node.type === 'Literal' ? node.value : node.quasis.map(quasi => quasi.value.cooked ?? quasi.value.raw).join('');
const API_AT = /\/api(?=[/?#\s]|$)/i;
const mentionsApi = node => isText(node) && API_AT.test(textOf(node));
const prefixOnly = text => /^\/api(?:\/v1)?\/?$/i.test(text.trim());

function reachesApi(node, scope, seen = new Set()) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(child => reachesApi(child, scope, seen));
  if (seen.has(node)) return false;
  seen.add(node);
  if (node.type === 'Literal') return typeof node.value === 'string' && API_AT.test(node.value);
  if (node.type === 'TemplateElement') return API_AT.test(node.value.cooked ?? node.value.raw);
  if (node.type === 'Identifier') {
    const binding = lookup(scope, node.name);
    return binding?.kind === 'const' && reachesApi(binding.init, binding.scope, seen);
  }
  return Object.entries(node).some(([key, value]) => !SKIP_KEYS.has(key) && value && typeof value === 'object'
    && !(key === 'property' && node.type === 'MemberExpression' && !node.computed)
    && !(key === 'key' && node.type === 'Property' && !node.computed)
    && reachesApi(value, scope, seen));
}

class Unreadable extends Error {
  constructor(at, reason, always = false) { super(reason); this.at = at; this.always = always; }
}

const ROOT = { depth: 0, deep: null, path: new Set() };

function deeper(trail, node, label) {
  if (trail.path.has(node)) throw new Unreadable(null, `${label} 绕回了自己，认不到底`);
  return { depth: trail.depth + 1, deep: trail.deep ?? (trail.depth >= MAX_DEPTH ? label : null), path: new Set(trail.path).add(node) };
}

function alternatives(node, scope, file, trail, consume) {
  const { deep } = trail;
  if (node.type === 'Literal') {
    if (consume) file.consumed.add(node);
    return [[{ text: node.value, pos: node.start + 1, deep }]];
  }
  if (consume) file.consumed.add(node);
  let found = [[]];
  node.quasis.forEach((quasi, index) => {
    found = found.map(parts => [...parts, { text: quasi.value.cooked ?? quasi.value.raw, pos: quasi.start, deep }]);
    if (index >= node.expressions.length) return;
    const next = node.quasis[index + 1];
    const inner = hole(node.expressions[index], scope, file, trail, consume, /^[/?]/.test(next.value.cooked ?? next.value.raw));
    found = found.flatMap(parts => inner.map(more => [...parts, ...more]));
    if (found.length > MAX_ALTERNATIVES) throw new Unreadable(node.start, `一条地址拼出了 ${MAX_ALTERNATIVES} 种以上写法`);
    if (found.some(parts => parts.length > MAX_PARTS)) throw new Unreadable(node.start, `一条地址拼了 ${MAX_PARTS} 截以上`);
  });
  return found;
}

function hole(expression, scope, file, trail, consume, beforePath = false) {
  const { deep } = trail;
  if (expression.type === 'CallExpression' && expression.callee.type === 'Identifier'
      && expression.callee.name === 'encodeURIComponent' && !lookup(scope, 'encodeURIComponent')) return [[{ hole: ID, deep }]];
  if (isText(expression)) return alternatives(expression, scope, file, trail, consume);
  if (expression.type === 'ConditionalExpression' && isText(expression.consequent) && isText(expression.alternate)) {
    return [...alternatives(expression.consequent, scope, file, trail, consume), ...alternatives(expression.alternate, scope, file, trail, consume)];
  }
  if (beforePath && expression.type === 'CallExpression' && expression.callee.type === 'Identifier') {
    const binding = lookup(scope, expression.callee.name);
    const helper = binding?.kind === 'const' ? binding.init : null;
    if (helper?.type === 'ArrowFunctionExpression' && isText(helper.body)) {
      const inner = { vars: new Map(), parent: binding.scope };
      for (const param of helper.params) for (const name of patternNames(param)) inner.vars.set(name, { kind: 'param', init: null, scope: inner });
      return alternatives(helper.body, inner, file, deeper(trail, helper, `\`\${${expression.callee.name}(…)}\``), false);
    }
  }
  if (expression.type === 'Identifier') {
    const binding = lookup(scope, expression.name);
    if (binding?.kind === 'const' && isText(binding.init)) {
      return alternatives(binding.init, binding.scope, file, deeper(trail, binding.init, `\`\${${expression.name}}\``), false);
    }
    if (binding && mentionsApi(binding.init)) {
      throw new Unreadable(expression.start, `\`\${${expression.name}}\` 认到的是 ${binding.kind}，不是 const，认不出它拼出来的地址`, true);
    }
  }
  return [[{ hole: ANY, deep }]];
}

function addressOf(parts, node) {
  let joined = '';
  const at = [], deeps = [];
  for (const part of parts) {
    if (part.hole) { joined += part.hole; at.push(null); deeps.push(part.deep); continue; }
    for (let index = 0; index < part.text.length; index += 1) { joined += part.text[index]; at.push(part.pos + index); deeps.push(part.deep); }
  }
  const start = joined.search(/\/api(?=[/?#\s]|$)/i);
  if (start === -1) return null;
  let rest = joined.slice(start);
  const cut = rest.search(/[?#\s'"`]/);
  if (cut >= 0) rest = rest.slice(0, cut);
  const segments = rest.split('/').filter(Boolean);
  const own = at[start] !== null && at[start] >= node.start && at[start] < node.end;
  const text = '/' + segments.map(segment => segment.replaceAll(ID, '{id}').replaceAll(ANY, '{…}')).join('/');
  const result = { at: own ? at[start] : node.start, text };
  if (prefixOnly(rest.replaceAll(ID, '').replaceAll(ANY, ''))) return { ...result, prefix: true };
  const deep = deeps.slice(start, start + rest.length).find(Boolean);
  if (deep) return { ...result, problem: `认不出的地址写法：${deep} 一层套一层超过 ${MAX_DEPTH} 层，认不到底` };
  if (segments[1].toLowerCase() === 'v1') return { ...result, problem: `写死了 v1 地址（${text}）：调用方照旧写内部地址 /api/…，前缀在出口换` };
  const parsed = [];
  for (const segment of segments) {
    if (segment === ID) parsed.push({ kind: 'id' });
    else if (segment === ANY) parsed.push({ kind: 'any' });
    else if (segment.includes(ID) || segment.includes(ANY)) return { ...result, problem: `一段里半截写死半截表达式（${text}），认不出是哪个口子` };
    else parsed.push({ kind: 'lit', text: segment });
  }
  return { ...result, segments: parsed };
}

function scanSource(source, file, parseAst) {
  const ast = parseAst(source, { jsx: true, allowReturnOutsideFunction: true });
  const state = { consumed: new Set(), joined: new Set(), found: [], problems: [] };
  const line = offset => lineOf(source, offset);
  const emit = (node, scope) => {
    let found;
    try { found = alternatives(node, scope, state, ROOT, true); }
    catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      const own = error.at !== null && error.at >= node.start && error.at < node.end;
      if (error.always || reachesApi(node, scope)) state.problems.push(`${file}:${line(own ? error.at : node.start)} 认不出的地址写法：${error.message}`);
      return;
    }
    for (const parts of found) {
      const address = addressOf(parts, node);
      if (!address || address.prefix) continue;
      if (address.problem) state.problems.push(`${file}:${line(address.at)} ${address.problem}`);
      else state.found.push({ file, line: line(address.at), text: address.text, segments: address.segments });
    }
  };
  const isPlus = node => node.type === 'BinaryExpression' && node.operator === '+';
  const plusOperands = node => isPlus(node) ? [...plusOperands(node.left), ...plusOperands(node.right)] : [node];
  const plusNodes = node => isPlus(node) ? [node, ...plusNodes(node.left), ...plusNodes(node.right)] : [];
  const plusPrefixOnly = operands => {
    const fixed = operands.filter(isText).map(textOf).join('');
    const from = fixed.search(/\/api(?=[/?#\s]|$)/i);
    if (from === -1) return false;
    const rest = fixed.slice(from);
    const cut = rest.search(/[?#\s'"`]/);
    return prefixOnly(cut >= 0 ? rest.slice(0, cut) : rest);
  };
  const walk = (node, scope) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const child of node) walk(child, scope); return; }
    if (state.consumed.has(node)) return;
    if (['ImportDeclaration', 'ExportAllDeclaration', 'ImportExpression'].includes(node.type)
        || (node.type === 'ExportNamedDeclaration' && node.source)) return;
    if (isPlus(node) && !state.joined.has(node)) {
      for (const part of plusNodes(node)) state.joined.add(part);
      const operands = plusOperands(node);
      const named = operands.find(mentionsApi);
      if (named && !plusPrefixOnly(operands)) {
        state.problems.push(`${file}:${line(named.start)} 用 + 拼的地址认不出：改成一条模板串`);
        for (const operand of operands) if (isText(operand)) state.consumed.add(operand);
      }
    }
    if (isText(node)) { emit(node, scope); if (node.type === 'Literal') return; }
    let inner = scope;
    if (node.type === 'Program') {
      inner = { vars: new Map(), parent: null };
      hoistVars(node.body, inner);
      declareBlock(node.body, inner);
    } else if (isFunction(node)) {
      inner = { vars: new Map(), parent: scope };
      if (node.type === 'FunctionExpression' && node.id) inner.vars.set(node.id.name, { kind: 'declaration', init: null, scope: inner });
      for (const param of node.params) for (const name of patternNames(param)) inner.vars.set(name, { kind: 'param', init: null, scope: inner });
      if (node.body.type === 'BlockStatement') { hoistVars(node.body.body, inner); declareBlock(node.body.body, inner); }
      walk(node.params, inner);
      if (node.body.type === 'BlockStatement') walk(node.body.body, inner); else walk(node.body, inner);
      return;
    } else if (node.type === 'BlockStatement' || node.type === 'StaticBlock') {
      inner = { vars: new Map(), parent: scope };
      declareBlock(node.body, inner);
    } else if (node.type === 'SwitchStatement') {
      inner = { vars: new Map(), parent: scope };
      declareBlock(node.cases.flatMap(entry => entry.consequent), inner);
    } else if (['ForStatement', 'ForInStatement', 'ForOfStatement'].includes(node.type)) {
      inner = { vars: new Map(), parent: scope };
      const head = node.type === 'ForStatement' ? node.init : node.left;
      if (head?.type === 'VariableDeclaration' && head.kind !== 'var') declareBlock([head], inner);
    } else if (node.type === 'CatchClause') {
      inner = { vars: new Map(), parent: scope };
      for (const name of patternNames(node.param)) inner.vars.set(name, { kind: 'param', init: null, scope: inner });
    } else if (node.type === 'ClassExpression' && node.id) {
      inner = { vars: new Map([[node.id.name, { kind: 'declaration', init: null }]]), parent: scope };
    }
    for (const [key, value] of Object.entries(node)) if (!SKIP_KEYS.has(key) && value && typeof value === 'object') walk(value, inner);
  };
  walk(ast, null);
  return state;
}

async function scanMobile(root, readers) {
  const files = reachableFiles(root, readers);
  const addresses = [], problems = [];
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, RENDERER, file), 'utf8');
    let found;
    try { found = scanSource(source, `${RENDERER}/${file}`, readers.parseAst); }
    catch (error) { problems.push(`${RENDERER}/${file} 解析不了，认不出里面的地址：${error.message.split('\n')[0]}`); continue; }
    addresses.push(...found.found);
    problems.push(...found.problems);
  }
  return { files, addresses, problems };
}

const isParam = segment => segment.startsWith(':') || segment.includes('*') || segment.includes('(');
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

function backendTable(routes) {
  return [...routes].map(key => {
    const [method, route] = [key.slice(0, key.indexOf(' ')), key.slice(key.indexOf(' ') + 1)];
    return { method, path: route, segments: route.split('/').filter(Boolean) };
  }).filter(route => route.path.startsWith('/api/'));
}

function backendFor(address, backend) {
  const fits = route => route.segments.length === address.segments.length && route.segments.every((segment, index) => {
    const mine = address.segments[index];
    if (mine.kind === 'lit') return isParam(segment) || same(segment, mine.text);
    return mine.kind === 'id' ? isParam(segment) : true;
  });
  const hits = backend.filter(fits);
  if (!address.segments.every(segment => segment.kind === 'lit')) return hits;
  const exact = hits.filter(route => route.segments.every((segment, index) => !isParam(segment) && same(segment, address.segments[index].text)));
  return exact.length ? exact : hits;
}

function covers(row, method, segments) {
  const listed = row.path.split('/').filter(Boolean);
  return row.method === method && listed.length === segments.length
    && listed.every((segment, index) => isParam(segment) || (!isParam(segments[index]) && same(segment, segments[index])));
}

function readDesk(file, label = file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { return { rows: [], problems: [`${label} 读不了：${error.code || error.message}`] }; }
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
  if (lines[0] !== DESK_HEADER) return { rows: [], problems: [`${label}:1 表头不是「method<Tab>path<Tab>reason」，只桌面表读不出`] };
  const rows = [], problems = [], seen = new Set();
  lines.slice(1).forEach((line, index) => {
    const number = index + 2, columns = line.split('\t');
    if (columns.length !== 3) { problems.push(`${label}:${number} 不是三列`); return; }
    const [method, route, reason] = columns;
    if (!METHODS.has(method) || !/^\/api(?:\/[^/\s]+)+$/.test(route)) { problems.push(`${label}:${number} 方法或路径认不出：${method} ${route}`); return; }
    if (!reason.trim()) { problems.push(`${label}:${number} ${method} ${route} 没写原因`); return; }
    if (seen.has(`${method} ${route}`)) { problems.push(`${label}:${number} ${method} ${route} 重复`); return; }
    seen.add(`${method} ${route}`);
    rows.push({ method, path: route, reason, line: number });
  });
  return { rows, problems };
}

function checkRoutes(scan, { routes, rows, desk, deskLabel, forbidden }) {
  if (desk.problems.length) return { errors: desk.problems, candidates: [] };
  const backend = backendTable(routes);
  const errors = [...scan.problems], candidates = [], used = new Set();
  const doubled = new Set(desk.rows.filter(row => rows.some(listed => listed.method === row.method && same(listed.path, row.path))));
  for (const row of doubled) errors.push(`${deskLabel}:${row.line} ${row.method} ${row.path} 已经在 v1 名单里，只桌面表别再登`);
  for (const address of scan.addresses) {
    const hits = backendFor(address, backend);
    if (!hits.length) { errors.push(`${address.file}:${address.line} ${address.text} → 三种家的后台都没有这个口子：写错了，或者不是口子`); continue; }
    for (const route of hits) {
      const segments = route.segments.map((segment, index) => isParam(segment) && address.segments[index].kind === 'lit' ? address.segments[index].text : segment);
      const key = `${route.method} /${segments.join('/')}`;
      const listed = rows.find(row => covers(row, route.method, segments));
      const deskRow = !listed && desk.rows.find(row => covers(row, route.method, segments));
      if (deskRow) used.add(deskRow);
      const blocked = !listed && !deskRow && forbidden({ method: route.method, originalUrl: '/' + segments.map(segment => isParam(segment) ? 'probe' : segment).join('/') }, true);
      const kind = listed ? 'list' : deskRow ? 'desk' : blocked ? 'blocked' : null;
      candidates.push({ key, kind, from: `${address.file}:${address.line}` });
      if (!kind) errors.push(`${address.file}:${address.line} ${address.text} → ${key}：不在 v1 名单、只桌面表里，手机钥匙也不挡 ⇒ 手机真用就进 src/lib/api-v1-routes.tsv（v1 只加不改）；只有桌面点得到、或动态段展开出来手机不发的，进只桌面表写原因`);
    }
  }
  for (const row of desk.rows) if (!used.has(row) && !doubled.has(row)) errors.push(`${deskLabel}:${row.line} ${row.method} ${row.path} 过期：手机够得到的代码里已经没有地址会打到它，从只桌面表划掉`);
  return { errors: [...new Set(errors)], candidates };
}

module.exports = { reachableFiles, scanSource, scanMobile, readDesk, checkRoutes };
