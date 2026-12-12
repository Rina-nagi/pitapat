'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { loadParser, productFiles } = require('./code-length');
const { assertLedgerShrinks, countEntries } = require('./ledger-fork-point');

const root = path.join(__dirname, '..');
const LEDGER = 'test/fixtures/outbound-request-legacy.tsv';
const EXEMPT = new Set(['src/lib/outbound-request.js', 'src/lib/HomeConnection.js']);
const MODULES = new Set(['http', 'https', 'undici', 'ws', 'net', 'tls']);
const SOURCE = /\.(?:cjs|mjs|js)$/;
const GLOBALS = new Set(['globalThis', 'global']);
const BLOCKS = new Set(['BlockStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement',
  'SwitchStatement', 'CatchClause', 'StaticBlock', 'Program']);

function childrenOf(node) {
  const children = [];
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const value = node[key];
    if (Array.isArray(value)) children.push(...value.filter((item) => item && typeof item.type === 'string'));
    else if (value && typeof value.type === 'string') children.push(value);
  }
  return children;
}

function moduleName(value) {
  if (typeof value !== 'string') return null;
  const bare = value.startsWith('node:') ? value.slice(5) : value;
  return MODULES.has(bare) ? bare : null;
}

function collectPattern(pattern, names) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') names.add(pattern.name);
  else if (pattern.type === 'ObjectPattern') for (const property of pattern.properties) collectPattern(property.value ?? property, names);
  else if (pattern.type === 'ArrayPattern') for (const item of pattern.elements) collectPattern(item, names);
  else if (pattern.type === 'AssignmentPattern') collectPattern(pattern.left, names);
  else if (pattern.type === 'RestElement') collectPattern(pattern.argument, names);
}

const isFunction = (node) => /^(?:Arrow)?Function/.test(node.type);

function ownNames(node) {
  const names = new Set();
  if (!isFunction(node)) return names;
  for (const param of node.params) collectPattern(param, names);
  if (node.id && node.type !== 'FunctionDeclaration') names.add(node.id.name);
  return names;
}

const isScope = (node) => isFunction(node) || BLOCKS.has(node.type);

function declareInto(statement, names) {
  if (!statement) return;
  if (statement.type === 'VariableDeclaration') {
    for (const declaration of statement.declarations) collectPattern(declaration.id, names);
  } else if ((statement.type === 'FunctionDeclaration' || statement.type === 'ClassDeclaration') && statement.id) {
    names.add(statement.id.name);
  } else if (statement.type === 'ImportDeclaration') {
    for (const specifier of statement.specifiers) collectPattern(specifier.local, names);
  } else if ((statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportDefaultDeclaration')
    && statement.declaration) {
    declareInto(statement.declaration, names);
  }
}

function hoistedVars(node, names) {
  if (!node || isFunction(node)) return;
  if (node.type === 'VariableDeclaration' && node.kind === 'var') {
    for (const declaration of node.declarations) collectPattern(declaration.id, names);
  }
  for (const child of childrenOf(node)) hoistedVars(child, names);
}

function scopeNamesOf(node) {
  const names = ownNames(node);
  if (node.type === 'CatchClause') {
    collectPattern(node.param, names);
    return names;
  }
  if (node.type === 'ForStatement' || node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
    for (const head of [node.init, node.left]) {
      if (head && head.type === 'VariableDeclaration') {
        for (const declaration of head.declarations) collectPattern(declaration.id, names);
      }
    }
    return names;
  }
  if (node.type === 'SwitchStatement') {
    for (const branch of node.cases) for (const statement of branch.consequent) declareInto(statement, names);
    return names;
  }
  const statements = isFunction(node)
    ? (node.body.type === 'BlockStatement' ? node.body.body : [])
    : (Array.isArray(node.body) ? node.body : []);
  for (const statement of statements) declareInto(statement, names);
  if (node.type === 'Program' || isFunction(node)) hoistedVars(node.type === 'Program' ? node : node.body, names);
  return names;
}

function isPropertyKey(node, parent) {
  if (!parent) return false;
  if (parent.type === 'MemberExpression') return parent.property === node && !parent.computed;
  return (parent.type === 'Property' || parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition')
    && parent.key === node && !parent.shorthand && !parent.computed;
}

function fromGlobalDestructuring(node, ancestors) {
  const parent = ancestors[ancestors.length - 1];
  if (!parent || parent.type !== 'Property' || parent.value !== node || !parent.shorthand) return false;
  const pattern = ancestors[ancestors.length - 2];
  if (!pattern || pattern.type !== 'ObjectPattern') return false;
  const declarator = ancestors[ancestors.length - 3];
  if (!declarator || declarator.type !== 'VariableDeclarator' || declarator.id !== pattern) return false;
  return !!declarator.init && declarator.init.type === 'Identifier' && GLOBALS.has(declarator.init.name);
}

function isSourceFetch(node, parent, ancestors, scopes) {
  if (fromGlobalDestructuring(node, ancestors)) return true;
  if (isPropertyKey(node, parent)) {
    return parent.type === 'MemberExpression' && parent.object.type === 'Identifier' && GLOBALS.has(parent.object.name);
  }
  if (parent && parent.type === 'MemberExpression' && parent.property === node && parent.computed) return true;
  if (parent) {
    if (parent.type === 'VariableDeclarator' && parent.id === node) return false;
    if ((parent.type === 'FunctionDeclaration' || parent.type === 'ClassDeclaration') && parent.id === node) return false;
    if (parent.type === 'ImportSpecifier' && parent.local === node) return false;
    if ((parent.type === 'ImportDefaultSpecifier' || parent.type === 'ImportNamespaceSpecifier') && parent.local === node) return false;
    if (parent.type === 'LabeledStatement' || parent.type === 'BreakStatement' || parent.type === 'ContinueStatement') return false;
  }
  return !scopes.some((scope) => scope.has('fetch'));
}

function isGlobalObject(node, scopes) {
  return node?.type === 'Identifier' && GLOBALS.has(node.name)
    && !scopes.some(scope => scope.has(node.name));
}

function isSourceWebSocket(node, parent, ancestors, scopes) {
  if (node.type === 'MemberExpression') {
    const key = node.computed ? node.property.value : node.property.name;
    return key === 'WebSocket' && isGlobalObject(node.object, scopes);
  }
  if (node.type === 'Property' && ancestors.at(-1)?.type === 'ObjectPattern') {
    const declaration = ancestors.at(-2);
    const key = node.computed ? node.key.value : node.key.name ?? node.key.value;
    return key === 'WebSocket' && declaration?.type === 'VariableDeclarator'
      && isGlobalObject(declaration.init, scopes);
  }
  if (node.type !== 'Identifier' || node.name !== 'WebSocket' || isPropertyKey(node, parent)) return false;
  if (parent?.type === 'MemberExpression' && parent.property === node) return false;
  if (['LabeledStatement', 'BreakStatement', 'ContinueStatement'].includes(parent?.type)) return false;
  return !scopes.some(scope => scope.has('WebSocket'));
}

const LOCAL_LISTENERS = new Map([['net', 'createServer'], ['ws', 'WebSocketServer']]);

function isLocalListenerImport(name, call, parent, declaration) {
  if (!LOCAL_LISTENERS.has(name) || call.arguments.length !== 1 || declaration?.kind !== 'const'
      || parent?.type !== 'VariableDeclarator' || parent.init !== call
      || parent.id.type !== 'ObjectPattern' || parent.id.properties.length !== 1) return false;
  const [property] = parent.id.properties;
  return property.type === 'Property' && !property.computed
    && property.key.type === 'Identifier' && property.key.name === LOCAL_LISTENERS.get(name)
    && property.value.type === 'Identifier';
}

function scanSource(code, parseAst) {
  const counts = new Map();
  const hit = (syntax) => counts.set(syntax, (counts.get(syntax) || 0) + 1);
  const ast = parseAst(code, { jsx: true, allowReturnOutsideFunction: true });
  const visit = (node, ancestors, scopes) => {
    const parent = ancestors[ancestors.length - 1];
    const inner = isScope(node) ? [...scopes, scopeNamesOf(node)] : scopes;
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require') {
      const first = node.arguments[0];
      const name = moduleName(first && first.type === 'Literal' ? first.value : null);
      if (name && !isLocalListenerImport(name, node, parent, ancestors.at(-2))) hit(name);
    }
    if (node.type === 'ImportDeclaration' && node.source) {
      const name = moduleName(node.source.value);
      if (name) hit(name);
    }
    if (node.type === 'ImportExpression' && node.source && node.source.type === 'Literal') {
      const name = moduleName(node.source.value);
      if (name) hit(name);
    }
    if (node.type === 'Identifier' && node.name === 'fetch' && isSourceFetch(node, parent, ancestors, inner)) hit('fetch');
    if (isSourceWebSocket(node, parent, ancestors, inner)) hit('WebSocket');
    for (const child of childrenOf(node)) visit(child, [...ancestors, node], inner);
  };
  visit(ast, [], []);
  return counts;
}

function sourceFiles(directory = root) {
  return productFiles(directory)
    .filter((file) => (file.startsWith('src/') || file.startsWith('bin/')) && SOURCE.test(file) && !EXEMPT.has(file));
}

async function collect(directory = root) {
  const parseAst = await loadParser(root);
  const found = new Map();
  for (const file of sourceFiles(directory)) {
    const counts = scanSource(fs.readFileSync(path.join(directory, file), 'utf8'), parseAst);
    for (const [syntax, count] of counts) found.set(`${file}\t${syntax}`, count);
  }
  return found;
}

function parseLedger(text) {
  const rows = new Map();
  const trimmed = text.replaceAll('\r\n', '\n').replace(/\n$/, '');
  if (!trimmed.trim()) return rows;
  for (const [index, line] of trimmed.split('\n').entries()) {
    const cells = line.split('\t');
    if (cells.length !== 4) throw new Error(`${LEDGER}:${index + 1} 要「文件 / 写法 / 次数 / 谁清」四格，这行是 ${cells.length} 格`);
    const [file, syntax, count, who] = cells;
    if (!file || !syntax || !who || !/^\d+$/.test(count)) throw new Error(`${LEDGER}:${index + 1} 有一格空着或次数不是数：${line}`);
    const key = `${file}\t${syntax}`;
    if (rows.has(key)) throw new Error(`${LEDGER}:${index + 1} 「${key}」重复了：一格只记一行，次数写在这一行里`);
    rows.set(key, Number(count));
  }
  return rows;
}

function readLedger() {
  return parseLedger(fs.readFileSync(path.join(root, LEDGER), 'utf8'));
}

function compare(found, ledger) {
  const issues = [];
  for (const [key, count] of found) {
    const allowed = ledger.get(key);
    if (allowed === undefined) {
      const [file, syntax] = key.split('\t');
      issues.push(`${file}：新出现的往外请求源头（${syntax}）——走 src/lib/outbound-request.js；家这条线走 HomeConnection`);
    } else if (count > allowed) {
      issues.push(`${key}：${count} 处，旧账记的是 ${allowed} 处，多的那几处走 outbound-request`);
    } else if (count < allowed) {
      issues.push(`${key}：只剩 ${count} 处，旧账记的是 ${allowed} 处——收掉了几行就把旧账这一行改小`);
    }
  }
  for (const key of ledger.keys()) {
    if (!found.has(key)) issues.push(`${key}：旧账上有，代码里没有了——把这一行划掉`);
  }
  return issues;
}

test('src/ 和 bin/ 里往外发请求的源头都在旧账上，一个不多一个不少', async () => {
  const issues = compare(await collect(), readLedger());
  assert.deepEqual(issues, []);
});

test('出站旧账只许减：行数和总次数不超过合并基点', t => {
  assertLedgerShrinks(t, root, LEDGER, text => countEntries(parseLedger(text)));
});

test('该红的一种都不能漏：出站能力和未获准的导入形状', async () => {
  const parseAst = await loadParser(root);
  const shapes = {
    'fetch 直接叫': ['fetch(url)', 'fetch'],
    'globalThis.fetch': ['globalThis.fetch(url)', 'fetch'],
    'global.fetch': ['global.fetch(url)', 'fetch'],
    '存起来再叫': ['const f = fetch; f(url)', 'fetch'],
    '兜底写法': ['(deps.fetch || fetch)(url)', 'fetch'],
    '块里注入了自己的 fetch，块外还是全局的': ['{ const fetch = injected; fetch(url); } const f = fetch;', 'fetch'],
    'require node:https': ["require('node:https').request(url)", 'https'],
    'require undici': ["const { request } = require('undici')", 'undici'],
    'import node:http': ["import http from 'node:http'", 'http'],
    'require ws': ["new (require('ws'))(url)", 'ws'],
    'require node:net': ["require('node:net').connect(80)", 'net'],
    '整模块即使只调 createServer': ["const net = require('net'); net.createServer()", 'net'],
    '直接取模块成员': ["const listener = require('net').createServer", 'net'],
    'ESM 具名导入': ["import { createServer } from 'node:net'", 'net'],
    '解构多一个 connect': ["const { createServer, connect } = require('node:net')", 'net'],
    '解构带 rest': ["const { createServer, ...rest } = require('node:net')", 'net'],
    '解构用计算键': ["const { ['createServer']: listener } = require('net')", 'net'],
    'http 解构不豁免': ["const { createServer } = require('node:http')", 'http'],
    'https 解构不豁免': ["const { createServer } = require('node:https')", 'https'],
    'tls 解构不豁免': ["const { createServer } = require('node:tls')", 'tls'],
    'require tls': ["require('tls').connect(443)", 'tls'],
    '从 globalThis 解构出来': ['const { fetch } = globalThis; fetch(url);', 'fetch'],
  };
  for (const [label, [code, syntax]] of Object.entries(shapes)) {
    const counted = scanSource(code, parseAst).get(syntax);
    assert.ok(counted >= 1, `${label} 该被数出来`);
  }
  assert.equal(scanSource(shapes['块里注入了自己的 fetch，块外还是全局的'][0], parseAst).get('fetch'), 1,
    '块里的注入不该把块外那一次全局 fetch 一起免掉');
});

test('该绿的不能误伤：本地 fetch、注释、字符串、仅取 net.createServer', async () => {
  const parseAst = await loadParser(root);
  const green = [
    '// 这里以前是 fetch(url)',
    "const text = 'fetch(url)';",
    'this.fetch(url);',
    'deps.fetch(url);',
    'function fetchPlans() { return prefetch(); }',
    'const { fetch } = deps; fetch(url);',
    'function fetch(url) { return url; } fetch(1);',
    'const fetch = (url) => url; fetch(2);',
    'fetch(1); function fetch(url) { return url; }',
    'try { run(); } catch (fetch) { fetch(url); }',
    'if (ready) { var fetch = injected; } fetch(url);',
    'const client = { fetch: (url) => url };',
    "const { createServer } = require('node:net'); createServer()",
    "const { createServer: listener } = require('net'); listener()",
  ];
  for (const code of green) {
    assert.deepEqual([...scanSource(code, parseAst)], [], `这句不该红：${code}`);
  }
});

test('ws 只取 WebSocketServer 算本机监听：走文件扫描入口，取 WebSocket、整包、两个一起取、ESM 照旧算往外连', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'outbound-ws-server-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', directory]);
  fs.mkdirSync(path.join(directory, 'src/ws'), { recursive: true });
  const sources = {
    'src/ws/listener.js': "const { WebSocketServer } = require('ws'); new WebSocketServer({ noServer: true });",
    'src/ws/client.js': "const { WebSocket } = require('ws'); new WebSocket(url);",
    'src/ws/whole.js': "const ws = require('ws'); new ws.WebSocketServer({ noServer: true });",
    'src/ws/both.js': "const { WebSocketServer, WebSocket } = require('ws');",
    'src/ws/esm.mjs': "import { WebSocketServer } from 'ws';",
  };
  for (const [file, code] of Object.entries(sources)) fs.writeFileSync(path.join(directory, file), code);
  const found = await collect(directory);
  assert.equal(found.has('src/ws/listener.js\tws'), false);
  for (const file of ['src/ws/client.js', 'src/ws/whole.js', 'src/ws/both.js', 'src/ws/esm.mjs']) {
    assert.equal(found.get(`${file}\tws`), 1, file);
  }
});

test('新函数自己和 HomeConnection.js 不算源头', async () => {
  const parseAst = await loadParser(root);
  const found = await collect();
  assert.equal(found.has('src/lib/outbound-request.js\tfetch'), false);
  assert.equal(found.has('src/lib/HomeConnection.js\thttp'), false);
  assert.equal(scanSource(fs.readFileSync(path.join(root, 'src/lib/outbound-request.js'), 'utf8'), parseAst).get('fetch'), 1,
    '新函数里那一处全局 fetch 要先数出来，才证明豁免是按文件生效的');
});

test('旧账上调和下调都报出来，重复行当场不收', () => {
  const one = parseLedger('src/a.js\tfetch\t2\t未排单');
  const two = parseLedger('src/a.js\tfetch\t3\t未排单');
  assert.deepEqual(compare(new Map([['src/a.js\tfetch', 3]]), one), [
    'src/a.js\tfetch：3 处，旧账记的是 2 处，多的那几处走 outbound-request',
  ]);
  assert.deepEqual(compare(new Map([['src/a.js\tfetch', 1]]), two), [
    'src/a.js\tfetch：只剩 1 处，旧账记的是 3 处——收掉了几行就把旧账这一行改小',
  ]);
  assert.deepEqual(compare(new Map(), one), ['src/a.js\tfetch：旧账上有，代码里没有了——把这一行划掉']);
  assert.throws(() => parseLedger('src/a.js\tfetch\t2\t未排单\nsrc/a.js\tfetch\t1\t未排单'), /重复/);
});

test('全局 WebSocket 走文件扫描入口：直接、成员和解构别名都红，旧账同文件新增也红', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'outbound-ws-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', directory]);
  fs.mkdirSync(path.join(directory, 'src/lib'), { recursive: true });
  fs.mkdirSync(path.join(directory, 'bin'));
  const sources = {
    'src/direct.js': 'new WebSocket(url);',
    'src/member.js': 'new globalThis.WebSocket(url);',
    'bin/alias.js': 'const { WebSocket: W } = globalThis; new W(url);',
    'src/old.js': 'fetch(url); new WebSocket(url);',
    'src/lib/outbound-request.js': 'new WebSocket(url);',
    'src/lib/HomeConnection.js': 'new globalThis.WebSocket(url);',
    'src/shadow.js': 'function local(WebSocket) { return new WebSocket(url); }',
  };
  for (const [file, code] of Object.entries(sources)) fs.writeFileSync(path.join(directory, file), code);
  const found = await collect(directory);
  const issues = compare(found, parseLedger('src/old.js\tfetch\t1\t未排单'));
  for (const file of ['src/direct.js', 'src/member.js', 'bin/alias.js', 'src/old.js']) {
    assert.equal(found.get(`${file}\tWebSocket`), 1, file);
    assert.ok(issues.some(issue => issue.startsWith(`${file}：`) && issue.includes('WebSocket')), file);
  }
  assert.equal(found.has('src/shadow.js\tWebSocket'), false);
  assert.equal(found.has('src/lib/outbound-request.js\tWebSocket'), false);
  assert.equal(found.has('src/lib/HomeConnection.js\tWebSocket'), false);
  assert.equal(issues.length, 4);
  fs.writeFileSync(path.join(directory, 'src/old.js'), 'fetch(url); WebSocket; new WebSocket(url);');
  const grown = compare(await collect(directory), parseLedger('src/old.js\tfetch\t1\t未排单\nsrc/old.js\tWebSocket\t1\t未排单'));
  assert.ok(grown.some(issue => issue.includes('src/old.js\tWebSocket：2 处')));
});

test('全局 WebSocket 绑定两头：作用域遮蔽放过，嵌套块外、条件两臂及取别名拦住', async () => {
  const parseAst = await loadParser(root);
  const red = [
    'new global.WebSocket(url);',
    'new globalThis["WebSocket"](url);',
    'const W = WebSocket; new W(url);',
    'const W = globalThis.WebSocket; new W(url);',
    'const { ["WebSocket"]: W } = globalThis;',
    'function named() { return new WebSocket(url); }',
    'if (ready) { const WebSocket = injected; } else { new WebSocket(url); }',
    'if (ready) { new WebSocket(url); } else { const WebSocket = injected; }',
    '{ const WebSocket = injected; new WebSocket(url); } new WebSocket(url);',
    'try { run(); } catch (WebSocket) { new WebSocket(url); } new WebSocket(url);',
  ];
  for (const code of red) assert.ok(scanSource(code, parseAst).get('WebSocket') >= 1, code);
  const green = [
    '// new WebSocket(url)',
    'const text = "new globalThis.WebSocket(url)";',
    'function local(WebSocket) { return new WebSocket(url); }',
    'function local({ WebSocket }) { return new WebSocket(url); }',
    'const WebSocket = injected; new WebSocket(url);',
    'new WebSocket(url); function WebSocket() {}',
    'if (ready) { var WebSocket = injected; } new WebSocket(url);',
    'try { run(); } catch (WebSocket) { new WebSocket(url); }',
    'const f = function WebSocket() { return new WebSocket(url); };',
    'class WebSocket {} new WebSocket(url);',
    'const { WebSocket: W } = local; new W(url);',
    'function local(globalThis) { return new globalThis.WebSocket(url); }',
    'function local(globalThis) { const { WebSocket: W } = globalThis; return new W(url); }',
    'new client.WebSocket(url);',
  ];
  for (const code of green) assert.deepEqual([...scanSource(code, parseAst)], [], code);
});