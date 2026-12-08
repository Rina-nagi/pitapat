const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LIMITS, LEDGER, TOP, loadParser, measureSource, measureRepo, loadLedger, readLedger, compare, ledgerSize } = require('./code-length');

const { assertLedgerShrinks } = require('./ledger-fork-point');

const root = path.join(__dirname, '..');
const EMPTY = () => ({ 文件: {}, 函数: {}, 嵌套: {} });
let parseAst;

test.before(async () => {
  parseAst = await loadParser(root);
});

const measure = (code, file = 'src/x.js') => measureSource(code, file, parseAst);
const fn = (measured, name) => measured.functions.find((record) => record.name === name);
const lines = (count, make) => Array.from({ length: count }, (_, index) => make(index)).join('\n');

test('长度：产品代码的文件、函数、嵌套都在线内或记在旧账上，旧账的数和现在一模一样', async () => {
  const ledger = loadLedger(root);
  const violations = compare(await measureRepo(root), ledger);
  assert.deepEqual(violations, [], violations.join('\n'));
});

test('长度旧账只许减：三栏条数不超过合并基点', t => {
  assertLedgerShrinks(t, root, LEDGER, text => ledgerSize(readLedger(text)));
});

test('压行、删空行、删注释不改条数', () => {
  const normal = [
    '// 读配置',
    'function load(file) {',
    '  const text = read(file);',
    '',
    '  if (!text) {',
    '    return null;',
    '  }',
    '  const value = JSON.parse(text);',
    '  value.loaded = true;',
    '  return value;',
    '}',
  ].join('\n');
  const squeezed = 'function load(file) { const text = read(file); if (!text) { return null; } const value = JSON.parse(text); value.loaded = true; return value; }';
  const a = measure(normal);
  const b = measure(squeezed);
  assert.equal(a.statements, b.statements);
  assert.equal(fn(a, 'load').statements, 6);
  assert.equal(fn(b, 'load').statements, 6);
});

test('数的是自己的语句：内层函数的语句不算进外层，函数声明本身算外层一条', () => {
  const measured = measure([
    'function outer() {',
    '  const a = 1;',
    '  function inner() { const b = 2; return b; }',
    '  return inner() + a;',
    '}',
  ].join('\n'));
  assert.equal(fn(measured, 'outer').statements, 3);
  assert.equal(fn(measured, 'outer › inner').statements, 2);
  assert.equal(measured.statements, 6);
});

test('类成员各算一条：方法、字段、静态初始化块', () => {
  assert.equal(measure('class C { static { initialize(); } }').statements, 3);
  assert.equal(measure('class C { field = 1; save() {} }').statements, 3);
});

test('export 算一条；带着声明的只算那条声明，不重复算', () => {
  assert.equal(measure("export { a }; export default foo; export * from './x';").statements, 3);
  assert.equal(measure('export default async () => {};').statements, 1);
  assert.equal(measure('export const y = 1; export function f() {} export default class {}').statements, 3);
});

test('嵌套只管函数里：模块顶层套五层不报，同一段放进函数里报', () => {
  const five = 'if (a) { if (a) { if (a) { if (a) { if (a) {} } } } }';
  assert.deepEqual(compare([measure(five, 'src/top.js')], EMPTY()), []);
  assert.match(compare([measure(`function work() { ${five} }`, 'src/top.js')], EMPTY())[0], /src\/top\.js:1 里 work 有 5 层，超过 4/);
});

test('嵌套：else if 不加层，进内层函数从 0 算', () => {
  const measured = measure([
    'function deep(a) {',
    '  if (a) { for (const x of a) { while (x) { try { switch (x) { default: break; } } catch {} } } }',
    '  return () => { if (a) { if (a) {} } };',
    '}',
    'function chain(a) {',
    '  if (a) {} else if (a > 1) {} else if (a > 2) {} else if (a > 3) { if (a > 4) {} }',
    '}',
  ].join('\n'));
  assert.equal(fn(measured, 'deep').depth, 5);
  assert.equal(fn(measured, 'chain').depth, 2);
  assert.equal(fn(measured, 'deep › <匿名>').depth, 2);
});

test('名字：类方法带类名，回调用调用它的那句加外层名，同名按出现顺序加 #2', () => {
  const measured = measure([
    'class Store { save() { return 1; } }',
    'function createRouter(router) {',
    "  router.post('/api/x', (req, res) => res.end());",
    '  list.forEach(() => {});',
    '  list.forEach(() => {});',
    '}',
    'const helper = () => 1;',
  ].join('\n'));
  const names = measured.functions.map((record) => record.name);
  assert.deepEqual(names, [TOP, 'Store.save', 'createRouter', "createRouter › router.post('/api/x')",
    'createRouter › list.forEach()', 'createRouter › list.forEach() #2', 'helper']);
});

test('TS 文件去掉类型再量', () => {
  const measured = measure('export function add(a: number, b: number): number { const sum: number = a + b; return sum; }', 'kit/pi/x.ts');
  assert.equal(fn(measured, 'add').statements, 2);
});

test('.tsx 量不了就红、说清是长度检查还不认；.jsx 照常量', () => {
  assert.throws(() => measure('export function Card({ title }: { title: string }) { return <h1>{title}</h1>; }', 'desktop/renderer/src/Card.tsx'),
    /长度检查还量不了 \.tsx/);
  assert.equal(fn(measure('export function Card({ title }) { return <h1>{title}</h1>; }', 'desktop/renderer/src/Card.jsx'), 'Card').statements, 1);
});

test('超线又不在旧账上的红，点名文件或函数、说该怎么改', () => {
  const big = measure(lines(LIMITS.文件 + 1, (index) => `const a${index} = ${index};`), 'desktop/main/Big.js');
  const [fileHit] = compare([big], EMPTY());
  assert.match(fileHit, /desktop\/main\/Big\.js 有 301 条语句，超过 300：把一块按做的事挪进新文件（压行、删空行、删注释不减条数）/);

  const long = measure(`function work() {\n${lines(LIMITS.函数 + 1, (index) => `  step(${index});`)}\n}`, 'src/w.js');
  assert.deepEqual(compare([long], EMPTY()), [
    'src/w.js:1 里 work 有 41 条语句（不算里面的内层函数），超过 40：把一段按做的事拆成有名字的函数（压行、删空行、删注释不减条数）',
  ]);

  const deep = measure('function d(a) { if (a) { if (a) { if (a) { if (a) { if (a) {} } } } } }', 'src/d.js');
  assert.match(compare([deep], EMPTY())[0], /src\/d\.js:1 里 d 有 5 层，超过 4：提前 return/);
});

test('旧账上的：长了红、短了要改数、降到线下或找不到了要删', () => {
  const long = measure(`function work() {\n${lines(45, (index) => `  step(${index});`)}\n}`, 'src/w.js');
  const ledger = (number) => ({ ...EMPTY(), 函数: { 'src/w.js': { work: number } } });
  assert.deepEqual(compare([long], ledger(45)), []);
  assert.match(compare([long], ledger(44))[0], /src\/w\.js:1 里 work 有 45 条语句（不算里面的内层函数），比旧账记的 44 多：旧账只许减/);
  assert.match(compare([long], ledger(46))[0], /src\/w\.js:1 里 work 降到 45 条语句（不算里面的内层函数）了：把 test\/code-length-ledger\.json「函数」栏里它的数从 46 改成 45/);

  const short = measure('function work() { step(1); }', 'src/w.js');
  assert.match(compare([short], ledger(45))[0], /src\/w\.js 里 work 已经不超 40 条（或找不到了）：从 test\/code-length-ledger\.json「函数」栏删掉这条（原来记 45）/);
  const renamed = measure(`function job() {\n${lines(45, (index) => `  step(${index});`)}\n}`, 'src/w.js');
  assert.equal(compare([renamed], ledger(45)).length, 2, '改了名字：旧名字要删、新名字超线，两条都报');
});

test('旧账读坏了当场红，⛔ 当成没有旧账', () => {
  const broken = ['', '[', '[]', '{}', '{"文件":{},"函数":{}}', '{"文件":{"a.js":"many"},"函数":{},"嵌套":{}}',
    '{"文件":{},"函数":{"a.js":3},"嵌套":{}}', '{"文件":{},"函数":{"a.js":{"f":0}},"嵌套":{}}',
    '{"文件":{},"函数":{},"嵌套":{},"行数":{}}'];
  for (const text of broken) {
    assert.throws(() => readLedger(text), /test\/code-length-ledger\.json 读坏了.*旧账读不出来宁可红/, `这份要红：${text}`);
  }
  assert.deepEqual(readLedger('{"文件":{},"函数":{},"嵌套":{}}'), EMPTY());
});

test('旧账文件没了也是旧账读坏，⛔ 漏出裸的读文件错', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'code-length-'));
  try {
    assert.throws(() => loadLedger(empty), /test\/code-length-ledger\.json 读坏了（读不出这个文件：ENOENT）：旧账读不出来宁可红/);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});
