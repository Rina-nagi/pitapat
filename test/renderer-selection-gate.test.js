const test = require('node:test');
const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const path = require('node:path');
const { createRequire, SourceMap } = require('node:module');

const repo = path.join(__dirname, '..');
const renderer = 'desktop/renderer';
const fromDesktop = createRequire(path.join(repo, 'desktop/package.json'));
const { transformSync } = fromDesktop('esbuild');
const { parseAst } = fromDesktop('rollup/parseAst');
const shared = `${renderer}/src/retainedSelection.js`;
const exceptionLedger = 'test/fixtures/renderer-selection-exceptions.tsv';
const exceptionLimit = 20;
const replacement = '请接共用底子 retainedSelection.js，或在单上问主 agent 进例外表';
const sourceExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/;

function sourceFiles(dir) {
  return readdirSync(path.join(repo, dir), { withFileTypes: true }).flatMap(entry => {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sourceFiles(file);
    return sourceExtension.test(entry.name) ? [file] : [];
  });
}

function readExceptions(read = () => readFileSync(path.join(repo, exceptionLedger))) {
  const rows = new Map();
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(read());
    if (text === '') return rows;
    for (const [index, line] of text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').entries()) {
      const [file, fn, pointsJSON, reason, signer, expiry, extra] = line.split('\t');
      if (!reason?.trim() || signer !== 'architect' || expiry !== '不到期' || extra !== undefined) throw Error('例外必须有理由、批准人 architect 和到期日 不到期');
      const key = `${file}\t${fn}`;
      const points = JSON.parse(pointsJSON ?? 'null');
      if (!/^desktop\/renderer\/(src|mobile)\/[\w./-]+$/.test(file) || !sourceExtension.test(file) || file === shared || file.split('/').includes('..') ||
          !/^[\w$]+(?:\.[\w$]+)*$/.test(fn ?? '') || rows.has(key) ||
          !Array.isArray(points) || !points.length || !points.every(point => Array.isArray(point) && point.length === 3 && typeof point[0] === 'string' && point.slice(1).every(item => item === null || typeof item === 'string'))) throw Error(`第 ${index + 1} 行不是有效的唯一例外`);
      rows.set(key, { file, fn, points: points.map(point => JSON.stringify(point)) });
    }
  } catch (error) { throw Error(`${exceptionLedger}：读取例外失败／表读坏：${error.message}`); }
  return rows;
}

function parse(file, source) {
  const ext = path.extname(file);
  const loader = /tsx$/.test(ext) ? 'tsx' : /jsx$/.test(ext) ? 'jsx' : /ts$/.test(ext) ? 'ts' : null;
  const transformed = loader && transformSync(source, { loader, jsx: 'transform', sourcemap: 'external', sourcefile: file });
  const code = transformed ? transformed.code : source;
  const map = transformed && new SourceMap(JSON.parse(transformed.map));
  function lineAt(offset) {
    const lines = code.slice(0, offset).split('\n');
    const origin = map && map.findEntry(lines.length - 1, lines.at(-1).length).originalLine;
    return (origin ?? (lines.length - 1)) + 1;
  }
  return { ast: parseAst(code), lineAt };
}

const isFunction = node => /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(node.type);
const member = node => node?.type === 'MemberExpression' ? node.computed ? node.property.value : node.property.name : null;
const callName = node => node?.type === 'CallExpression' ? node.callee.name ?? member(node.callee) : null;
const isPromiseCallback = node => ['then', 'catch', 'finally'].includes(callName(node));
function ref(node) {
  if (node?.type === 'Identifier') return node.name;
  if (node?.type === 'ThisExpression') return 'this';
  if (node?.type === 'ChainExpression') return ref(node.expression);
  if (node?.type !== 'MemberExpression') return null;
  const base = ref(node.object), key = member(node);
  return base && typeof key === 'string' ? `${base}.${key}` : null;
}
function visit(node, callback, parent) {
  if (!node?.type) return;
  if (callback(node, parent) === false) return;
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) visit(child, callback, node);
    } else if (value?.type) visit(value, callback, node);
  }
}
function functionName(node, parent) {
  return node.id?.name || (parent?.type === 'VariableDeclarator' ? parent.id.name : ['Property', 'MethodDefinition'].includes(parent?.type) ? parent.key.name ?? parent.key.value : null);
}

const property = (object, name) => object.type === 'ObjectExpression' && object.properties.find(prop => (prop.key?.name ?? prop.key?.value) === name);
const hasSignal = node => node.arguments.some(arg => property(arg, 'signal'));
function isReadCall(node) {
  const name = callName(node);
  if (!name || node.arguments.some(arg => {
    const method = property(arg, 'method')?.value;
    return method && (method.type !== 'Literal' || !/^(GET|HEAD)$/i.test(method.value));
  })) return false;
  return /^(?:api|request|query|file|image|health|text|arrayBuffer|fetcher|fetch|read|load|list|lookup|search|preview|probe|check|get)$|^(?:onRead|fetch|read|load|list|lookup|search|preview|probe|get)[A-Z]/.test(name) || hasSignal(node);
}
function readCalls(expression) {
  const calls = [];
  visit(expression, node => {
    if (isFunction(node)) return false;
    if (isReadCall(node)) calls.push(node);
  });
  return calls;
}

function returnedChecks(fn) {
  if (fn.body.type !== 'BlockStatement') return [fn.body];
  const checks = [];
  visit(fn.body, node => {
    if (isFunction(node)) return false;
    if (node.type === 'ReturnStatement' && node.argument) checks.push(node.argument);
  });
  return checks;
}

function handWrittenReads(file, source) {
  const { ast, lineAt } = parse(file, source);
  const fileScope = { name: 'module', nodes: [], bindings: new Set(), predicates: new Map() };
  const scopes = [fileScope], controllers = new Set(), parents = new WeakMap();
  function descend(node, scope, parentNode) {
    parents.set(node, parentNode);
    if (isFunction(node) || node.type === 'ClassDeclaration') {
      const name = functionName(node, parentNode);
      const chain = name && scope === fileScope ? name : name ? `${scope.name}.${name}` : scope.name;
      const promiseReads = isPromiseCallback(parentNode) ? readCalls(parentNode.callee.object) : [];
      const outer = scope;
      scope = { name: chain, nodes: [], bindings: new Set(node.params?.map(param => param.name)), predicates: new Map(), parent: outer, owner: outer.owner ?? chain, promiseReads };
      if (name && (node.type === 'FunctionDeclaration' || isFunction(node) && parentNode?.type === 'VariableDeclarator')) {
        outer.bindings.add(name);
        outer.predicates.set(name, { scope, checks: returnedChecks(node) });
      }
      scopes.push(scope);
    }
    scope.nodes.push(node);
    if (node.type === 'VariableDeclarator') scope.bindings.add(node.id.name);
    if (node.type === 'NewExpression' && ref(node.callee)?.split('.').at(-1) === 'AbortController') controllers.add(scope.owner);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) descend(child, scope, node);
      } else if (value?.type) descend(value, scope, node);
    }
  }
  descend(ast, fileScope);

  const mutations = new Set(), flags = new Map();
  function declaringScope(scope, name) {
    while (scope.parent && !scope.bindings.has(name)) scope = scope.parent;
    return scope;
  }
  function binding(scope, reference) {
    return reference && `${scopes.indexOf(declaringScope(scope, reference.split('.')[0]))}:${reference}`;
  }
  for (const scope of scopes) for (const node of scope.nodes) {
    if (node.type === 'UpdateExpression') mutations.add(binding(scope, ref(node.argument)));
    if (node.type === 'AssignmentExpression') {
      const key = ref(node.left);
      if (['+=', '-='].includes(node.operator) || key?.endsWith('.current') && node.right.type === 'Literal' && node.right.value === null) mutations.add(binding(scope, key));
    }
    const value = node.type === 'AssignmentExpression' ? node.right : node.type === 'VariableDeclarator' ? node.init : null;
    const target = ref(node.left ?? node.id);
    if (typeof value?.value === 'boolean' && target && !target.includes('.')) {
      const key = binding(scope, target), values = flags.get(key) ?? new Set();
      values.add(value.value); flags.set(key, values);
    }
  }

  function comparesCounter(node, scope) {
    if (node.type !== 'BinaryExpression' || !/^(?:!|=)==?$/.test(node.operator)) return false;
    const left = ref(node.left), right = ref(node.right);
    return left && right && left !== right && [left, right].some(name => mutations.has(binding(scope, name)));
  }
  function callsCounterPredicate(node, scope) {
    if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier') return false;
    const name = node.callee.name, predicate = declaringScope(scope, name).predicates.get(name);
    return predicate?.checks.some(check => {
      let compared = false;
      visit(check, part => {
        if (compared || isFunction(part)) return false;
        compared = comparesCounter(part, predicate.scope);
      });
      return compared;
    });
  }
  function readSite(call) {
    let target = null;
    for (let parent = parents.get(call); parent && !isFunction(parent); parent = parents.get(parent)) {
      if (parent.type === 'VariableDeclarator' || parent.type === 'AssignmentExpression') {
        target = ref(parent.id ?? parent.left);
        break;
      }
      if (parent.type.endsWith('Statement')) break;
    }
    const argument = call.arguments[0];
    const route = argument?.type === 'Literal' && typeof argument.value === 'string' ? argument.value : ref(argument);
    return [ref(call.callee) ?? callName(call), target, route];
  }
  const sites = new Map();
  for (const scope of scopes) {
    let reads = scope.promiseReads ?? [];
    const note = (call, part) => {
      const key = `${scope.name}:${call.start}`;
      if (!sites.has(key) || part.start < sites.get(key).offset) sites.set(key, { fn: scope.name, call, offset: part.start });
    };
    for (const node of scope.nodes) {
      if (node.type === 'AwaitExpression') {
        const awaited = readCalls(node.argument);
        if (awaited.length) reads = awaited;
      }
      if (controllers.has(scope.owner) && isReadCall(node) && hasSignal(node)) note(node, node);
      const condition = node.type === 'LogicalExpression' ? node.left : node.test;
      if (!condition || !reads.length || condition.start <= reads.at(-1).start) continue;
      visit(condition, part => {
        if (isFunction(part)) return false;
        const checked = ref(part.type === 'UnaryExpression' && part.operator === '!' ? part.argument : part);
        const flag = checked && (checked.endsWith('.signal.aborted') || (part === condition || part.type === 'UnaryExpression') && flags.get(binding(scope, checked))?.size === 2);
        if (flag || comparesCounter(part, scope) || callsCounterPredicate(part, scope)) for (const call of reads) note(call, part);
      });
    }
  }
  return [...sites.values()].map(({ fn, call, offset }) => ({ file, fn, line: lineAt(offset), point: JSON.stringify(readSite(call)) }));
}

function checkExceptions(sites, exceptions, allowedExceptions = exceptionLimit) {
  const problems = [];
  if (exceptions.size !== allowedExceptions) problems.push(`${exceptionLedger}：例外 ${exceptions.size} 行，与上限 ${allowedExceptions} 不符`);
  const remaining = new Map([...exceptions].map(([key, { points }]) => [key, [...points]]));
  for (const { file, fn, line, point } of sites) {
    const points = remaining.get(`${file}\t${fn}`);
    const index = points?.indexOf(point) ?? -1;
    if (index < 0) problems.push(`${file}:${line} ${fn}：${replacement}`);
    else points.splice(index, 1);
  }
  for (const [key, { file, fn }] of exceptions) {
    for (const point of remaining.get(key)) problems.push(`从例外删掉 ${file} ${fn} ${point}`);
  }
  return problems;
}

test('renderer selection reads use retainedSelection.js unless individually approved as exceptions', () => {
  const paths = ['src', 'mobile'].flatMap(surface => sourceFiles(`${renderer}/${surface}`));
  const sites = paths.filter(file => file !== shared).flatMap(file => {
    try { return handWrittenReads(file, readFileSync(path.join(repo, file), 'utf8')); }
    catch (error) { throw Error(`${file}：读取源码失败：${error.message}`); }
  });
  const problems = checkExceptions(sites, readExceptions());
  assert.equal(problems.length, 0, problems.join('\n'));
});

test('new hand-written counters, effect cleanup flags, and abortable reads name the source line and replacement', () => {
  const snippets = [
    ['mobile/Probe.ts', 5, `let epoch = 0;
export async function read(api: (url: string) => Promise<unknown>) {
  const request = ++epoch;
  const result = await api('/rows');
  if (request === epoch) return result;
}`],
    ['src/Probe.jsx', 4, `function Panel({ api }) {
  useEffect(() => {
    let ignore = false;
    api('/rows').then(result => { if (!ignore) setRows(result); });
    return () => { ignore = true; };
  }, [api]);
  return <section />;
}`],
    ['src/Probe.js', 4, `function reader(api) {
  const controller = new AbortController();
  return {
    read: () => api('/rows', { signal: controller.signal }),
    dispose: () => controller.abort(),
  };
}`],
  ];
  for (const [name, line, source] of snippets) {
    const file = `${renderer}/${name}`, sites = handWrittenReads(file, source);
    assert.equal(sites.length, 1);
    assert.equal(sites[0].line, line);
    assert.deepEqual(checkExceptions(sites, new Map(), 0), [`${file}:${line} ${sites[0].fn}：${replacement}`]);
  }
  assert.deepEqual(handWrittenReads(`${renderer}/src/NoRead.jsx`, `
    const label = 'const controller = new AbortController()';
    function save(api) {
      const controller = new AbortController();
      return api('/rows', { method: 'PUT', signal: controller.signal });
    }
  `), []);
});

test('named generation predicates report the call following the read', () => {
  const file = `${renderer}/mobile/Probe.js`;
  const sites = handWrittenReads(file, `function makeReader(api) {
  let epoch = 0;
  const current = started => started === epoch;
  return async function read(path) {
    const started = ++epoch;
    const result = await api(path);
    if (!current(started)) return;
    return result;
  };
}`);
  assert.deepEqual(sites.map(({ fn, line }) => [fn, line]), [['makeReader.read', 7]]);
  assert.deepEqual(checkExceptions(sites, new Map(), 0), [`${file}:7 makeReader.read：${replacement}`]);
});

test('unreadable, invalid UTF-8, and malformed exception ledgers are red', () => {
  for (const read of [() => { throw Error('ENOENT'); }, () => Buffer.from([0xff]), () => Buffer.from('broken row')]) {
    assert.throws(() => readExceptions(read), /读取例外失败／表读坏/);
  }
});

test('exceptions require a reason, architect approval, and a permanent expiry', () => {
  const row = `${renderer}/src/Example.js\tread\t[["api","item","path"]]\t独立流\tarchitect\t不到期`;
  assert.equal(readExceptions(() => Buffer.from(row)).size, 1);
  for (const bad of [row.replace('独立流', ' '), row.replace('architect', 'other'), row.replace('不到期', '以后'), `${row}\n${row}`]) {
    assert.throws(() => readExceptions(() => Buffer.from(bad)), /读取例外失败／表读坏/);
  }
});

test('an exception matches only its listed point and cannot go stale or above its limit', () => {
  const file = `${renderer}/src/Example.js`, fn = 'read', point = '["api","item","path"]';
  const exceptions = readExceptions(() => Buffer.from(`${file}\t${fn}\t[${point}]\t独立流\tarchitect\t不到期`));
  const listed = { file, fn, point, line: 4 };
  assert.deepEqual(checkExceptions([listed], exceptions, 1), []);
  assert.deepEqual(checkExceptions([listed, { ...listed, line: 7 }], exceptions, 1), [`${file}:7 read：${replacement}`]);
  assert.ok(checkExceptions([], exceptions, 1).includes(`从例外删掉 ${file} ${fn} ${point}`));
  assert.ok(checkExceptions([listed], exceptions, 0).some(message => message.includes('与上限 0 不符')));
  assert.ok(checkExceptions([], new Map(), 1).some(message => message.includes('与上限 1 不符')));
});
