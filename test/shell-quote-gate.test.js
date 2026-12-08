'use strict';

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { loadParser } = require('./code-length');

const ROOT = path.join(__dirname, '..');
const HELPER = 'test/shell-quote.js';
const ADVICE = `用 ${HELPER} 的 shellQuote 按字面插进去`;
const SHEBANG = /^#!\s*(?:\/bin\/(?:ba)?sh|\/usr\/bin\/env\s+(?:ba)?sh)\b/;
const SHELL = /(?:^|\/)(?:ba)?sh$/;
let parseAst;
before(async () => { parseAst = await loadParser(ROOT); });

function testSources(root) {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '*.js', '*.cjs', '*.mjs'],
    { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
  return listed.split('\0').filter(file => file && file.split('/').includes('test') && !file.includes('node_modules/') && fs.existsSync(path.join(root, file)))
    .map(file => ({ file, source: fs.readFileSync(path.join(root, file), 'utf8') }));
}

const text = node => node?.type === 'Literal' && typeof node.value === 'string' ? node.value
  : node?.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked
  : undefined;
const operands = node => node?.type === 'BinaryExpression' && node.operator === '+' ? [...operands(node.left), ...operands(node.right)] : [node];
const opens = node => node?.type === 'TemplateLiteral' ? SHEBANG.test(node.quasis[0].value.cooked)
  : node?.type === 'ArrayExpression' ? opens(node.elements[0])
  : node?.type === 'BinaryExpression' && node.operator === '+' ? SHEBANG.test(text(operands(node)[0]) ?? '')
  : SHEBANG.test(text(node) ?? '');
const quoted = node => node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'shellQuote';
const isFunction = node => /Function(?:Declaration|Expression)$/.test(node?.type ?? '');

function scan({ file, source }) {
  if (!source.includes('#!') && !/['"`]-c['"`]/.test(source) && !/\bshellQuote\b/.test(source)) return [];
  const ast = parseAst(source.replace(/^#!.*/, line => '//' + line.slice(2)), { allowReturnOutsideFunction: true });
  const issues = [];
  const report = (node, what) => issues.push(`${file}:${source.slice(0, node.start).split('\n').length} ${what}`);
  const parents = new WeakMap();
  const bodies = [];
  const calls = [];
  (function walk(node, parent) {
    parents.set(node, parent);
    const defines = node.type === 'FunctionDeclaration' ? node.id?.name
      : node.type === 'VariableDeclarator' && isFunction(node.init) && node.id.type === 'Identifier' ? node.id.name : undefined;
    if (defines === 'shellQuote' && file !== HELPER) report(node, `自己写了一份 shellQuote：${ADVICE}`);
    if (opens(node) && !opens(parent)) bodies.push(node);
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier') calls.push(node);
    if (node.type === 'ArrayExpression') node.elements.forEach((item, at) => {
      const program = at > 0 ? node.elements[at - 1] : parent?.type === 'CallExpression' && parent.arguments[0] !== node ? parent.arguments[0] : undefined;
      if (text(item) === '-c' && SHELL.test(text(program) ?? '') && node.elements[at + 1]) bodies.push(node.elements[at + 1]);
    });
    for (const child of Object.values(node)) for (const item of [child].flat()) if (item?.type) walk(item, node);
  })(ast);

  const sinks = new Map();
  const seen = new Set();
  const names = (pattern, name) => pattern?.type === 'Identifier' && pattern.name === name;
  const loopOrCatch = (up, name) => {
    const own = up.type === 'CatchClause' ? up.param : up.type === 'ForStatement' ? up.init : /^For(?:In|Of)Statement$/.test(up.type) ? up.left : undefined;
    return names(own, name) || (own?.type === 'VariableDeclaration' && own.declarations.some(item => names(item.id, name)));
  };
  const binding = identifier => {
    for (let up = parents.get(identifier); up; up = parents.get(up)) {
      if (isFunction(up)) {
        const index = up.params.findIndex(param => names(param, identifier.name));
        if (index >= 0) return { param: up, index };
        if (up.type === 'FunctionExpression' && names(up.id, identifier.name)) return { fn: up };
      }
      if (loopOrCatch(up, identifier.name)) return {};
      if (!Array.isArray(up.body)) continue;
      for (const statement of up.body) {
        if (statement.type === 'FunctionDeclaration' && names(statement.id, identifier.name)) return { fn: statement };
        const found = statement.type === 'VariableDeclaration' && statement.declarations.find(item => names(item.id, identifier.name));
        if (found) return isFunction(found.init) ? { fn: found.init } : { init: found.init };
      }
    }
    return {};
  };
  const sink = ({ param, index }) => sinks.set(param, index);
  const safe = expr => quoted(expr) || text(expr) !== undefined || (expr.type === 'Literal' && typeof expr.value === 'number');
  const value = expr => {
    if (safe(expr)) return;
    if (expr.type === 'TemplateLiteral') expr.expressions.forEach(value);
    else if (expr.type === 'BinaryExpression' && expr.operator === '+') operands(expr).forEach(value);
    else if (expr.type === 'ConditionalExpression') [expr.consequent, expr.alternate].forEach(value);
    else report(expr, `插进 shell 的 \`${source.slice(expr.start, expr.end)}\` 没经 shellQuote：${ADVICE}`);
  };
  const body = node => {
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (text(node) !== undefined) return;
    if (node.type === 'TemplateLiteral') {
      const [only] = node.expressions;
      const through = node.expressions.length === 1 && /^#![^\n]*\n$/.test(node.quasis[0].value.cooked) && !node.quasis[1].value.cooked.trim()
        && only.type === 'Identifier' && binding(only);
      if (through?.param) sink(through);
      else node.expressions.forEach(value);
    } else if (node.type === 'ArrayExpression') node.elements.forEach(body);
    else if (node.type === 'BinaryExpression' && node.operator === '+') operands(node).forEach(value);
    else if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && node.callee.property.name === 'join' && node.callee.object.type === 'ArrayExpression') body(node.callee.object);
    else if (node.type === 'Identifier') {
      const found = binding(node);
      if (found.param) sink(found);
      else body(found.init);
    }
  };
  bodies.forEach(body);
  for (let before = -1; before !== seen.size;) {
    before = seen.size;
    for (const call of calls) {
      const { fn } = binding(call.callee);
      if (sinks.has(fn)) body(call.arguments[sinks.get(fn)]);
    }
  }
  return issues;
}

test('shell code written in tests takes every interpolated value through the shared shellQuote', () => {
  const issues = testSources(ROOT).flatMap(scan);
  assert.deepEqual(issues, [], issues.join('\n'));
});

test('the shared shellQuote hands sh the value byte for byte', { skip: process.platform === 'win32' && 'sh 只在 Mac / Linux 上有' }, () => {
  const { shellQuote } = require('./shell-quote');
  for (const value of ["plain", "with space", "it's", "$HOME `id` $(id) \\ \" ' '' \n end", '', 42]) {
    assert.equal(execFileSync('/bin/sh', ['-c', `printf %s ${shellQuote(value)}`], { encoding: 'utf8' }), String(value));
  }
});

test('the gate finds shell code by its shebang, sh -c and the helpers that pass a whole script through, and names the line', () => {
  const cases = [
    ['exec "${bin}" "$@"', '`#!/bin/sh\\nexec "${bin}" "$@"\\n`', 1],
    ['quoted', '`#!/bin/sh\\nexec ${shellQuote(bin)} "$@"\\n`', 0],
    ['literal shell text and numbers', '`#!/bin/bash\\necho ${"$HOME"} ${3}\\n`', 0],
    ['env sh', '`#!/usr/bin/env sh\\ncat ${file}\\n`', 1],
    ['not shell', '`#!/usr/bin/env python3\\nprint(${x})\\n`', 0],
    ['plain template', '`echo ${x}`', 0],
    ['array', '["#!/bin/sh", `exec ${bin}`, ""].join("\\n")', 1],
    ['concatenation', '"#!/bin/sh\\nexec " + bin', 1],
    ['sh -c', 'execFileSync("/bin/sh", ["-c", `cat ${JSON.stringify(f)}`])', 1],
    ['bash -c quoted', 'spawn("bash", ["-c", `cat ${shellQuote(f)}`])', 0],
    ['sh -c runs a command built elsewhere', 'execFileSync("sh", ["-c", buildCommand()])', 0],
    ['node -c is not shell', 'execFileSync("node", ["-c", `x ${y}`])', 0],
    ['picks between literal shell text', '"#!/bin/sh\\nprintf x\\n" + (failure ? "exit 1\\n" : "exec sleep 60\\n")', 0],
    ['picks between a quoted and a raw path', '`#!/bin/sh\\nexec ${ok ? shellQuote(a) : b}`', 1],
    ['shebang text joined to a template whose value is quoted', '"#!/bin/sh\\n" + `printf %s ${shellQuote(label)}\\n`', 0],
    ['shebang text joined to a template with a raw value', '"#!/bin/sh\\n" + `printf %s ${label}\\n`', 1],
    ['a callback runs a command it is handed', '({ run(command) { return spawnSync("/bin/sh", ["-c", command]); } })', 0],
    ['sh -c behind a wrapper', 'spawn(PYTHON, [TIMEOUT, "5", "sh", "-c", `echo $$ > ${JSON.stringify(f)}`])', 1],
    ['/bin/sh -c behind a wrapper, quoted', 'run(TIMEOUT, ["1", "/bin/sh", "-c", `echo $$ > ${shellQuote(f)}`])', 0],
  ];
  for (const [name, expression, count] of cases) {
    const issues = scan({ file: 'test/a.test.js', source: `const x = 1;\nconst made = ${expression};\n` });
    assert.equal(issues.length, count, `${name}: ${issues.join(' | ')}`);
    if (count) assert.match(issues[0], /^test\/a\.test\.js:2 /, name);
  }
  const through = [
    'function put(file, content) {',
    '  fs.writeFileSync(file, `#!/bin/sh\\n${content}`);',
    '}',
    'const run = script => spawnSync("/bin/sh", ["-c", script]);',
    'const blocked = `echo > ${marker}`;',
    "put(a, 'exit 0\\n');",
    'put(a, [`echo ${shellQuote(marker)}`, "exit 1"].join("\\n"));',
    'put(a, `echo ${marker}`);',
    'put(a, blocked);',
    'run(`rm ${target}`);',
    'run(made());',
    'const script = `rm -rf ${dir}`;',
    'spawnSync("bash", ["-c", script]);',
  ].join('\n');
  const lines = issues => issues.map(issue => Number(issue.split(' ')[0].split(':')[1])).sort((a, b) => a - b);
  assert.deepEqual(lines(scan({ file: 'test/b.test.js', source: through })), [5, 8, 10, 12]);
  assert.match(scan({ file: 'test/a.test.js', source: 'const made = "#!/bin/sh\\n" + `printf %s ${label}`;' })[0], /插进 shell 的 `label` 没经 shellQuote/);
  const sameName = [
    '{',
    '  function put(text) { return `#!/bin/sh\\n${text}`; }',
    '  put(`printf %s ${shellQuote(label)}\\n`);',
    '  put(`printf %s ${label}\\n`);',
    '}',
    '{',
    '  function put(text) { return text.length; }',
    '  put(`plain label: ${label}`);',
    '}',
    'test("c", () => { const put = text => fs.writeFileSync(f, `#!/bin/sh\\n${text}`); put(`echo ${other}`); });',
    'function outer(file, content) { fs.writeFileSync(file, `#!/bin/sh\\n${content}`); }',
    'test("d", () => { outer(f, `echo ${nested}`); });',
    'test("e", outer => { outer(f, `not a script ${label}`); });',
    'const script = `rm ${dir}`;',
    'for (const script of scripts) spawn("sh", ["-c", script]);',
  ].join('\n');
  assert.deepEqual(lines(scan({ file: 'test/f.test.js', source: sameName })), [4, 10, 12]);
  const copies = [
    "const { shellQuote } = require('./shell-quote');",
    'const shellQuote = value => `"${value}"`;',
    'function shellQuote(value) { return value; }',
  ].join('\n');
  assert.deepEqual(scan({ file: 'test/c.test.js', source: copies }).map(issue => issue.split(' ')[0]), ['test/c.test.js:2', 'test/c.test.js:3']);
  const scoped = [
    'test("a", () => { const script = `echo ${shellQuote(a)}`; spawn("sh", ["-c", script]); });',
    'test("b", () => { const script = `echo ${b}`; spawn("sh", ["-c", script]); });',
  ].join('\n');
  assert.deepEqual(lines(scan({ file: 'test/e.test.js', source: scoped })), [2]);
  assert.deepEqual(scan({ file: HELPER, source: fs.readFileSync(path.join(ROOT, HELPER), 'utf8') }), []);
  assert.deepEqual(scan({ file: 'test/d.js', source: '#!/usr/bin/env node\nconst s = `#!/bin/sh\\n${x}`;\n' }).map(issue => issue.split(' ')[0]), ['test/d.js:2']);
});
