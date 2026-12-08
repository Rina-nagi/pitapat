const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadParser, productFiles } = require('./code-length');
const { assertLedgerShrinks, countEntries } = require('./ledger-fork-point');

const ROOT = path.join(__dirname, '..');
const WRAPPER = 'kit/core/command/runCommand.js';
const LEDGER = 'test/fixtures/child-process-legacy.tsv';
const ADVICE = `一次性命令走 ${WRAPPER}；常驻子进程见后台配方『起别的程序的』`;
const ASYNC = '异步';
const SYNC = '同步';
const STDIN = 'stdin 缺 error';
const KINDS = [ASYNC, SYNC, STDIN];
const METHODS = { spawn: ASYNC, exec: ASYNC, execFile: ASYNC, fork: ASYNC,
  spawnSync: SYNC, execSync: SYNC, execFileSync: SYNC };
const NAMESPACE = 'namespace';
const SCOPES = new Set(['BlockStatement', 'CatchClause', 'SwitchStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement']);
let parseAst;
before(async () => { parseAst = await loadParser(ROOT); });

function walk(node, scope, visit, parent, edge) {
  if (!node?.type) return;
  const fn = /Function(?:Declaration|Expression)$/.test(node.type);
  const current = fn || SCOPES.has(node.type) ? { parent: scope, bindings: new Map(), fn } : scope;
  visit(node, current, parent, edge);
  for (const [key, child] of Object.entries(node)) {
    if (Array.isArray(child)) child.forEach(item => walk(item, current, visit, node, key));
    else if (child?.type) walk(child, current, visit, node, key);
  }
}

function memberName(node) {
  return node?.type === 'MemberExpression' ? (node.computed ? node.property.value : node.property.name) : undefined;
}

function moduleSource(node) {
  if (node?.type === 'AwaitExpression') return moduleSource(node.argument);
  return node?.type === 'ImportExpression' ? node.source.value
    : node?.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require'
      ? node.arguments[0]?.value : undefined;
}

const isChildProcess = source => source === 'child_process' || source === 'node:child_process';
const methodKind = name => Object.hasOwn(METHODS, name) ? METHODS[name] : null;

function lookup(scope, name) {
  for (let current = scope; current; current = current.parent) {
    if (current.bindings.has(name)) return current.bindings.get(name);
  }
  return null;
}

function isNamespace(node, scope) {
  return isChildProcess(moduleSource(node))
    || (node?.type === 'Identifier' && lookup(scope, node.name)?.kind === NAMESPACE);
}

function buildBindings(ast) {
  const ignored = new WeakSet();
  const imports = [];
  const waiting = [];
  const contexts = [];
  const bind = (node, scope, kind) => {
    ignored.add(node);
    const binding = { kind, uses: 0 };
    scope.bindings.set(node.name, binding);
    if (KINDS.includes(kind)) imports.push(binding);
    return binding;
  };
  function pattern(node, scope) {
    if (node.type === 'Identifier') bind(node, scope, null);
    else if (node.type === 'AssignmentPattern') pattern(node.left, scope);
    else if (node.type === 'RestElement') pattern(node.argument, scope);
    else if (node.type === 'ObjectPattern') node.properties.forEach(p => pattern(p.value || p.argument, scope));
    else if (node.type === 'ArrayPattern') node.elements.filter(Boolean).forEach(child => pattern(child, scope));
  }
  const root = { bindings: new Map(), fn: true };
  walk(ast, root, (node, scope, parent, edge) => {
    contexts.push({ node, scope, parent, edge });
    if (node.params) node.params.forEach(param => pattern(param, scope));
    if (node.type === 'FunctionDeclaration' && node.id) pattern(node.id, scope.parent);
    if (node.type === 'FunctionExpression' && node.id) pattern(node.id, scope);
    if (node.type === 'CatchClause' && node.param) pattern(node.param, scope);
    if (node.type === 'ClassDeclaration' && node.id) pattern(node.id, scope);
    if (node.type === 'ClassExpression' && node.id) ignored.add(node.id);
    if (node.type === 'ImportDeclaration') {
      for (const spec of node.specifiers) {
        const kind = spec.type === 'ImportSpecifier' ? methodKind(spec.imported.name || spec.imported.value) : NAMESPACE;
        bind(spec.local, scope, isChildProcess(node.source.value) ? kind : null);
      }
    }
    if (node.type !== 'VariableDeclarator') return;
    let target = scope;
    if (parent.kind === 'var') while (!target.fn) target = target.parent;
    pattern(node.id, target);
    if (node.init) waiting.push({ scope, target, node });
  });
  for (const { node, scope, target } of waiting) {
    if (node.id.type === 'Identifier' && isNamespace(node.init, scope)) bind(node.id, target, NAMESPACE);
    if (node.id.type === 'Identifier') {
      const source = node.init.type === 'Identifier' ? lookup(scope, node.init.name) : null;
      const kind = source?.kind ?? (isNamespace(node.init.object, scope) ? methodKind(memberName(node.init)) : null);
      if (kind === ASYNC || kind === SYNC) {
        if (source) source.uses++;
        bind(node.id, target, kind);
        ignored.add(node.init);
      }
    }
    if (node.id.type !== 'ObjectPattern' || !isNamespace(node.init, scope)) continue;
    for (const entry of node.id.properties) {
      if (entry.type !== 'Property') continue;
      const local = entry.value.type === 'AssignmentPattern' ? entry.value.left : entry.value;
      const kind = methodKind(entry.computed ? entry.key.value : (entry.key.name || entry.key.value));
      if (kind && local.type === 'Identifier') bind(local, target, kind);
    }
  }
  return { contexts, ignored, imports };
}

function isReference(node, parent, edge, ignored) {
  if (ignored.has(node) || parent?.type.startsWith('Import') && parent.type !== 'ImportExpression') return false;
  if (edge === 'key' || (edge === 'property' && parent.type === 'MemberExpression')) return parent.computed;
  return !['LabeledStatement', 'BreakStatement', 'ContinueStatement'].includes(parent?.type);
}

function inspect(code, file) {
  const counts = { [ASYNC]: 0, [SYNC]: 0, [STDIN]: 0 };
  if (file === WRAPPER) return counts;
  const { contexts, ignored, imports } = buildBindings(parseAst(code));
  let stdinHandled = false;
  for (const { node, scope, parent, edge } of contexts) {
    if (node.type === 'Identifier' && isReference(node, parent, edge, ignored)) {
      const binding = lookup(scope, node.name);
      if (binding && KINDS.includes(binding.kind)) {
        counts[binding.kind]++;
        binding.uses++;
      }
    }
    if (node.type === 'MemberExpression' && !ignored.has(node) && isNamespace(node.object, scope)) {
      const kind = methodKind(memberName(node));
      if (kind) counts[kind]++;
    }
    if (node.type !== 'CallExpression' || memberName(node.callee.object) !== 'stdin') continue;
    const method = memberName(node.callee);
    if (method === 'write' || method === 'end') counts[STDIN]++;
    if (['on', 'once', 'addListener', 'prependListener', 'prependOnceListener'].includes(method)
        && node.arguments[0]?.value === 'error') stdinHandled = true;
  }
  for (const binding of imports) if (!binding.uses) counts[binding.kind]++;
  if (stdinHandled) counts[STDIN] = 0;
  return counts;
}

function readLedger(text) {
  const rows = text.trimEnd().split(/\r?\n/).filter(Boolean);
  const entries = new Map();
  for (const row of rows) {
    const [file, kind, count, owner, ...extra] = row.split('\t');
    assert.ok(KINDS.includes(kind) && /^[1-9]\d*$/.test(count) && owner && !extra.length, `旧账格式不对：${row}`);
    const key = `${file}\t${kind}`;
    assert.ok(!entries.has(key), `旧账重复项：${key}`);
    entries.set(key, Number(count));
  }
  return entries;
}

function compare(files, ledger) {
  const remaining = new Map(ledger);
  const errors = [];
  for (const [file, counts] of files) {
    for (const kind of KINDS) {
      const key = `${file}\t${kind}`;
      const old = remaining.get(key) || 0;
      remaining.delete(key);
      if (counts[kind] > old) errors.push(`${file}：${kind} 现有 ${counts[kind]}，旧账 ${old}。${ADVICE}`);
      if (counts[kind] < old) errors.push(`${file}：${kind} 已从 ${old} 减到 ${counts[kind]}，请改小旧账`);
    }
  }
  for (const key of remaining.keys()) errors.push(`${key}：文件已不在扫描范围，请删旧账`);
  return errors;
}

function repoCounts() {
  return productFiles(ROOT).filter(file => /^(src|bin)\/.*\.(?:js|cjs|mjs)$/.test(file))
    .map(file => [file, inspect(fs.readFileSync(path.join(ROOT, file), 'utf8'), file)]);
}

test('后台子进程：仓里调用与旧账完全相等', () => {
  const ledger = readLedger(fs.readFileSync(path.join(ROOT, LEDGER), 'utf8'));
  const errors = compare(repoCounts(), ledger);
  assert.equal(errors.length, 0, errors.join('\n'));
});

test('子进程旧账只许减：行数和总次数不超过合并基点', t => {
  assertLedgerShrinks(t, ROOT, LEDGER, text => countEntries(readLedger(text)));
});

const REJECTED = [
  [ASYNC, "require('child_process').spawn('git')"],
  [ASYNC, "const { execFile } = require('node:child_process')"],
  [SYNC, "import { spawnSync } from 'node:child_process'"],
  [ASYNC, "const cp = require('child_process'); cp.fork('worker')"],
  [ASYNC, "class Foo { constructor({ execFile = require('child_process').execFile } = {}) {} }"],
  [STDIN, "child.stdin.write(x); child.stdin.on('close', closed)"],
];
const ALLOWED = [
  ['src/example.js', "// require('child_process').spawn('git')\nconst message = \"require('child_process').spawn('git')\""],
  ['bin/example.cjs', 'function spawnWindow() {} spawnWindow();'],
  [WRAPPER, "require('child_process').spawn('git'); child.stdin.end()"],
  ['src/example.mjs', "child.stdin.on('error', report); child.stdin.write(x); child.stdin.end()"],
];
for (const [kind, code] of REJECTED) {
  test(`子进程门拦 ${kind}：${code}`, () => {
    const file = 'src/example.js';
    assert.deepEqual(compare([[file, inspect(code, file)]], new Map()), [`${file}：${kind} 现有 1，旧账 0。${ADVICE}`]);
  });
}
for (const [file, code] of ALLOWED) {
  test(`子进程门放过：${file} ${code.split('\n')[0]}`, () => {
    assert.deepEqual(compare([[file, inspect(code, file)]], new Map()), []);
  });
}

test('本地别名不占额外次数，有一处旧账只放一处实际调用', () => {
  const file = 'src/example.js';
  const first = "const { execFile } = require('node:child_process'); const run = execFile; const go = run; go('git');";
  const ledger = new Map([[`${file}\t${ASYNC}`, 1]]);
  assert.deepEqual(compare([[file, inspect(first, file)]], ledger), []);
  assert.match(compare([[file, inspect(`${first} go('git');`, file)]], ledger)[0], /异步 现有 2，旧账 1/);
});

test('同文件异步旧账不准多出同步调用，删调用或删文件也得减旧账', () => {
  const file = 'src/example.js';
  const base = "const cp = require('node:child_process'); cp.execFile('git');";
  const ledger = new Map([[`${file}\t${ASYNC}`, 1]]);
  assert.deepEqual(compare([[file, inspect(base, file)]], ledger), []);
  assert.match(compare([[file, inspect(`${base} cp.execFileSync('git');`, file)]], ledger)[0], /同步 现有 1，旧账 0/);
  assert.match(compare([[file, inspect('', file)]], ledger)[0], /改小旧账/);
  assert.match(compare([], ledger)[0], /文件已不在扫描范围/);
});
