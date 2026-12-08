const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { loadParser, productFiles } = require('./code-length');
const { assertLedgerShrinks, countEntries } = require('./ledger-fork-point');

const root = path.join(__dirname, '..');
const ledger = 'test/fixtures/empty-on-failure-legacy.tsv';
const owner = '动到这处的单换';
const hint = '失败了往外抛，或记一行日志再回空；正当的「没找到」先判 error.code，别的照抛';
const RETURN = 'catch 里回空';
const ASSIGN = 'catch 里赋成空';
const PROMISE = '.catch 直接给空';
const ITEMS = new Set([RETURN, ASSIGN, PROMISE]);
const WORK = new Set(['CallExpression', 'NewExpression', 'AwaitExpression', 'ThrowStatement', 'TaggedTemplateExpression', 'YieldExpression', 'ImportExpression']);
const FUNCTIONS = new Set(['FunctionExpression', 'ArrowFunctionExpression']);
const NESTED_FUNCTIONS = new Set([...FUNCTIONS, 'FunctionDeclaration']);
const scanned = /^(?:src|bin)\//;
let parseAst;

test.before(async () => {
  parseAst = await loadParser(root);
});

const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

function readLedger(load = read) {
  try {
    const rows = new Map(), text = load(ledger).replaceAll('\r\n', '\n').replace(/\n$/, '');
    for (const [i, row] of (text ? text.split('\n') : []).entries()) {
      const [file, item, count, assignee, ...extra] = row.split('\t'), key = `${file}\t${item}`;
      if (!scanned.test(file) || !ITEMS.has(item) || !/^[1-9]\d*$/.test(count) || !Number.isSafeInteger(Number(count)) ||
          assignee !== owner || extra.length || rows.has(key)) {
        throw Error(`第 ${i + 1} 行不是有效的唯一旧账`);
      }
      rows.set(key, Number(count));
    }
    return rows;
  } catch (error) { throw Error(`${ledger} 旧账读坏：${error.message}`, { cause: error }); }
}

function* nodes(node, intoFunctions = true) {
  if (Array.isArray(node)) {
    for (const item of node) yield* nodes(item, intoFunctions);
    return;
  }
  if (!node || typeof node.type !== 'string') return;
  yield node;
  if (!intoFunctions && NESTED_FUNCTIONS.has(node.type)) return;
  for (const value of Object.values(node)) if (value && typeof value === 'object') yield* nodes(value, intoFunctions);
}

const isEmpty = (node) => (node?.type === 'ArrayExpression' && node.elements.length === 0)
  || (node?.type === 'ObjectExpression' && node.properties.length === 0)
  || (node?.type === 'Literal' && node.value === '')
  || (node?.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.every((quasi) => quasi.value.cooked === ''));

function emptiesOf(body, found) {
  const inside = [...nodes(body, false)];
  if (inside.some((node) => WORK.has(node.type))) return;
  for (const node of inside) {
    if (node.type === 'ReturnStatement' && isEmpty(node.argument)) found.push({ item: RETURN, at: node.start });
    if (node.type === 'AssignmentExpression' && node.operator === '=' && isEmpty(node.right)) found.push({ item: ASSIGN, at: node.start });
  }
}

function scan(code, file) {
  let ast;
  try {
    ast = parseAst(code, { jsx: true, allowReturnOutsideFunction: true });
  } catch (error) { throw Error(`${file}：回空门扫描读坏：${error.message}`, { cause: error }); }
  const found = [];
  for (const node of nodes(ast)) {
    if (node.type === 'CatchClause') emptiesOf(node.body, found);
    const handler = node.arguments?.[0];
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed
        && node.callee.property.name === 'catch' && FUNCTIONS.has(handler?.type)) {
      if (handler.body.type !== 'BlockStatement' && isEmpty(handler.body)) found.push({ item: PROMISE, at: handler.start });
      if (handler.body.type === 'BlockStatement') {
        const returns = [];
        emptiesOf(handler.body, returns);
        for (const { at } of returns) found.push({ item: PROMISE, at });
      }
    }
  }
  const lineOf = (offset) => code.slice(0, offset).split('\n').length;
  return found.map(({ item, at }) => ({ item, line: lineOf(at) })).sort((a, b) => a.line - b.line);
}

function collect(files = productFiles(root).filter((file) => scanned.test(file)), load = read) {
  const actual = new Map();
  for (const file of files) for (const { item, line } of scan(load(file), file)) {
    const key = `${file}\t${item}`;
    if (!actual.has(key)) actual.set(key, []);
    actual.get(key).push(line);
  }
  return actual;
}

function compare(actual, allowed) {
  const issues = [];
  for (const key of new Set([...actual.keys(), ...allowed.keys()])) {
    const [file, item] = key.split('\t'), lines = actual.get(key) ?? [], count = allowed.get(key) ?? 0;
    if (lines.length > count) issues.push(`${file}:${lines.join(',')} ${item}（实际 ${lines.length} / 旧账 ${count}）；${hint}`);
    if (lines.length < count) issues.push(`${file} ${item} 的旧账已减少（实际 ${lines.length} / 旧账 ${count}）；请同步删减旧账`);
  }
  return issues;
}

test('后台失败了不新增「什么都不做直接给空」，已经改掉的也从旧账删掉', () => {
  const allowed = readLedger();
  const issues = compare(collect(), allowed);
  assert.equal(issues.join('\n'), '');
});

test('回空旧账只许减：行数和总次数不超过合并基点', t => {
  assertLedgerShrinks(t, root, ledger, text => countEntries(readLedger(() => text)));
});

test('该红的写法：catch 里直接回空数组、空对象、空字符串，赋成空，.catch 直接给空；只定义了日志函数没调用也算', () => {
  const source = [
    `try { a(); } catch { return []; }`,
    `try { a(); } catch (error) { return {}; }`,
    `try { a(); } catch { text = ''; }`,
    'try { a(); } catch { return ``; }',
    `p.catch(() => []);`,
    `p.catch(function () { return {}; });`,
    `try { a(); } catch (error) { if (error.code === 'ENOENT') return []; return []; }`,
    `try { a(); } catch (error) { function warn() { log(error); } return []; }`,
    `try { a(); } catch (error) { const warn = () => log(error); return []; }`,
  ].join('\n');
  assert.deepEqual(compare(collect(['src/x.js'], () => source), new Map()), [
    `src/x.js:1,2,4,7,7,8,9 ${RETURN}（实际 7 / 旧账 0）；${hint}`,
    `src/x.js:3 ${ASSIGN}（实际 1 / 旧账 0）；${hint}`,
    `src/x.js:5,6 ${PROMISE}（实际 2 / 旧账 0）；${hint}`,
  ]);
});

test('该绿的写法：记了日志、判了错再往外抛、回 null、回有东西的、.catch 给 null 或先报、注释和字符串、内嵌函数自己回空', () => {
  const source = [
    `try { a(); } catch (error) { log(error); return []; }`,
    `try { a(); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }`,
    `try { a(); } catch { return null; }`,
    `try { a(); } catch { return [1]; }`,
    'try { a(); } catch { return `x`; }',
    `p.catch(() => null);`,
    `p.catch((error) => { report(error); return []; });`,
    `p.then(() => []);`,
    `// try { a(); } catch { return []; }`,
    `const tip = 'catch { return [] }';`,
    `try { a(); } catch {}`,
    `p.catch(() => {});`,
    `try { a(); } catch { function initial() { return []; } return null; }`,
    `try { a(); } catch { const initial = () => []; return null; }`,
    `p.catch(() => { function initial() { return {}; } return null; });`,
  ].join('\n');
  assert.deepEqual(compare(collect(['src/x.js'], () => source), new Map()), []);
});

test('回空次数和旧账一致才过，删掉调用仍须删减旧账', () => {
  const file = 'src/lib/x.js';
  const raised = readLedger(() => `${file}\t${RETURN}\t2\t${owner}`);
  assert.deepEqual(compare(collect([file], () => 'try { a(); } catch { return []; }\ntry { b(); } catch { return {}; }'), raised), []);
  assert.deepEqual(compare(new Map(), raised), [`${file} ${RETURN} 的旧账已减少（实际 0 / 旧账 2）；请同步删减旧账`]);
});

test('读不到旧账、旧账列坏、或源码扫不出时直接红', () => {
  assert.throws(() => readLedger(() => { throw Error('ENOENT'); }), /旧账读坏.*ENOENT/);
  for (const row of [
    `src/x.js\t${RETURN}\t1\t别的人`,
    `src/x.js\tcatch 里回 null\t1\t${owner}`,
    `desktop/x.js\t${RETURN}\t1\t${owner}`,
    `src/x.js\t${RETURN}\t0\t${owner}`,
    `src/x.js\t${RETURN}\t1\t${owner}\t多一列`,
    `src/x.js\t${RETURN}\t1\t${owner}\nsrc/x.js\t${RETURN}\t2\t${owner}`,
  ]) assert.throws(() => readLedger(() => row), /旧账读坏.*第 \d 行/);
  assert.throws(() => collect(['src/broken.js'], () => 'try { a( } catch {'), /src\/broken\.js：回空门扫描读坏/);
});
