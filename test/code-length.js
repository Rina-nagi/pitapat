const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire, stripTypeScriptTypes } = require('node:module');
const { pathToFileURL } = require('node:url');

const LIMITS = { 文件: 300, 函数: 40, 嵌套: 4 };
const KINDS = Object.keys(LIMITS);
const LEDGER = 'test/code-length-ledger.json';
const SOURCE = /\.(?:c|m)?[jt]sx?$/;
const TEST_CODE = /(?:^|\/)(?:test|tests|fixtures)\/|\.test\./;
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const NESTING = new Set(['IfStatement', 'SwitchStatement', 'TryStatement', 'DoWhileStatement', 'WhileStatement',
  'WithStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement']);
const DECLARATIONS = new Set(['VariableDeclaration', 'FunctionDeclaration', 'ClassDeclaration', 'ImportDeclaration',
  'MethodDefinition', 'PropertyDefinition', 'StaticBlock']);
const EXPORTS = new Set(['ExportNamedDeclaration', 'ExportDefaultDeclaration', 'ExportAllDeclaration']);
const TOP = '<顶层>';

async function loadParser(root) {
  let entry;
  try {
    entry = createRequire(path.join(root, 'desktop', 'package.json')).resolve('vite');
  } catch {
    throw new Error('长度检查要用 desktop 依赖里的 vite 解析源码：先在 desktop/ 下装依赖（npm --prefix desktop ci）');
  }
  return (await import(pathToFileURL(entry).href)).parseAst;
}

function productFiles(root) {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
  return [...new Set(listed.split('\0'))]
    .filter((file) => SOURCE.test(file) && !TEST_CODE.test(file) && fs.existsSync(path.join(root, file)))
    .sort();
}

function isStatement(node) {
  if (DECLARATIONS.has(node.type)) return true;
  if (EXPORTS.has(node.type)) return !node.declaration || !isStatement(node.declaration);
  return node.type.endsWith('Statement') && node.type !== 'BlockStatement' && node.type !== 'EmptyStatement';
}

function keyText(key) {
  if (!key) return '<匿名>';
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'PrivateIdentifier') return `#${key.name}`;
  if (key.type === 'Literal') return String(key.value);
  return '[计算出来的名字]';
}

function expressionText(node) {
  if (!node) return '';
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'ThisExpression') return 'this';
  if (node.type === 'MemberExpression') return `${expressionText(node.object)}.${node.computed ? '[]' : keyText(node.property)}`;
  if (node.type === 'CallExpression') return `${expressionText(node.callee)}()`;
  return '…';
}

function callLabel(call) {
  const first = call.arguments[0];
  const literal = first && first.type === 'Literal' && typeof first.value === 'string' ? `'${first.value}'` : '';
  return `${expressionText(call.callee)}(${literal})`;
}

function ownName(node, parent, className) {
  if (node.id && node.id.name) return node.id.name;
  if (!parent) return '<匿名>';
  if (parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') {
    const kind = parent.kind === 'get' || parent.kind === 'set' ? `${parent.kind} ` : '';
    return `${className || '<匿名类>'}.${kind}${keyText(parent.key)}`;
  }
  if (parent.type === 'Property') return keyText(parent.key);
  if (parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') return parent.id.name;
  if (parent.type === 'AssignmentExpression') return expressionText(parent.left);
  if (parent.type === 'CallExpression' || parent.type === 'NewExpression') return callLabel(parent);
  return '<匿名>';
}

function className(node, parent) {
  if (node.id && node.id.name) return node.id.name;
  if (parent && parent.type === 'VariableDeclarator' && parent.id.type === 'Identifier') return parent.id.name;
  return null;
}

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

function measureSource(code, file, parseAst) {
  if (/\.tsx$/.test(file)) {
    throw new Error('长度检查还量不了 .tsx（Node 自带的剥类型不认 JSX）：要加 .tsx 文件，先给 test/code-length.js 接上读得了 TSX 的解析');
  }
  const source = /\.tsx?$/.test(file) ? stripTypeScriptTypes(code, { mode: 'strip' }) : code;
  const ast = parseAst(source, { jsx: true, allowReturnOutsideFunction: true });
  const lineStarts = [0];
  for (let index = 0; index < source.length; index += 1) if (source[index] === '\n') lineStarts.push(index + 1);
  const lineOf = (offset) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lineStarts[middle] <= offset) low = middle; else high = middle - 1;
    }
    return low + 1;
  };

  const top = { name: TOP, line: 1, statements: 0, depth: 0 };
  const functions = [];
  let statements = 0;
  const visit = (node, parent, scope, depth, currentClass) => {
    if (FUNCTIONS.has(node.type)) {
      if (isStatement(node)) {
        statements += 1;
        scope.statements += 1;
      }
      const name = ownName(node, parent, currentClass);
      const record = { name: scope === top ? name : `${scope.name} › ${name}`, line: lineOf(node.start), statements: 0, depth: 0 };
      functions.push(record);
      for (const child of childrenOf(node)) visit(child, node, record, 0, null);
      return;
    }
    if (isStatement(node)) {
      statements += 1;
      scope.statements += 1;
    }
    const elseIf = node.type === 'IfStatement' && parent && parent.type === 'IfStatement' && parent.alternate === node;
    const nested = NESTING.has(node.type) && !elseIf ? depth + 1 : depth;
    if (nested > scope.depth) scope.depth = nested;
    const isClass = node.type === 'ClassDeclaration' || node.type === 'ClassExpression';
    const nextClass = isClass ? className(node, parent) : currentClass;
    for (const child of childrenOf(node)) visit(child, node, scope, nested, nextClass);
  };
  visit(ast, null, top, 0, null);

  const seen = new Map();
  for (const record of functions) {
    const count = (seen.get(record.name) || 0) + 1;
    seen.set(record.name, count);
    if (count > 1) record.name = `${record.name} #${count}`;
  }
  return { file, statements, functions: [top, ...functions] };
}

async function measureRepo(root) {
  const parseAst = await loadParser(root);
  return productFiles(root).map((file) => {
    try {
      return measureSource(fs.readFileSync(path.join(root, file), 'utf8'), file, parseAst);
    } catch (error) {
      throw new Error(`${file} 解析不了，长度检查量不出来：${error.message}`);
    }
  });
}

const badLedger = (why) => new Error(`${LEDGER} 读坏了（${why}）：旧账读不出来宁可红`);

function loadLedger(root) {
  let text;
  try {
    text = fs.readFileSync(path.join(root, LEDGER), 'utf8');
  } catch (error) {
    throw badLedger(`读不出这个文件：${error.code || error.message}`);
  }
  return readLedger(text);
}

function readLedger(text) {
  let ledger;
  try {
    ledger = JSON.parse(text);
  } catch (error) {
    throw badLedger(`不是合法 JSON：${error.message}`);
  }
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) throw badLedger('最外层要是一个对象');
  const extra = Object.keys(ledger).filter((kind) => !KINDS.includes(kind));
  if (extra.length) throw badLedger(`认不得的栏「${extra.join('」「')}」，只有 ${KINDS.join('、')} 三栏`);
  const positive = (value) => Number.isInteger(value) && value > 0;
  for (const kind of KINDS) {
    const column = ledger[kind];
    if (!column || typeof column !== 'object' || Array.isArray(column)) throw badLedger(`缺「${kind}」这一栏，或它不是对象`);
    for (const [file, value] of Object.entries(column)) {
      if (kind === '文件') {
        if (!positive(value)) throw badLedger(`「文件」栏 ${file} 记的不是正整数`);
        continue;
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw badLedger(`「${kind}」栏 ${file} 要是「名字 → 数」的对象`);
      for (const [name, number] of Object.entries(value)) {
        if (!positive(number)) throw badLedger(`「${kind}」栏 ${file} 里 ${name} 记的不是正整数`);
      }
    }
  }
  return ledger;
}

const HINT = {
  文件: '把一块按做的事挪进新文件',
  函数: '把一段按做的事拆成有名字的函数',
  嵌套: '提前 return / continue，或把里层拆成函数',
};
const UNIT = { 文件: '条语句', 函数: '条语句（不算里面的内层函数）', 嵌套: '层' };
const SQUEEZE = '压行、删空行、删注释不减条数';

function overLimit(measured) {
  const found = { 文件: new Map(), 函数: new Map(), 嵌套: new Map() };
  for (const { file, statements, functions } of measured) {
    if (statements > LIMITS.文件) found.文件.set(file, { value: statements });
    for (const { name, line, statements: own, depth } of functions) {
      if (name === TOP) continue;
      const key = `${file}\0${name}`;
      if (own > LIMITS.函数) found.函数.set(key, { value: own, line });
      if (depth > LIMITS.嵌套) found.嵌套.set(key, { value: depth, line });
    }
  }
  return found;
}

function where(kind, key, line) {
  if (kind === '文件') return key;
  const [file, name] = key.split('\0');
  return `${file}${line ? `:${line}` : ''} 里 ${name}`;
}

function compare(measured, ledger) {
  const violations = [];
  const found = overLimit(measured);
  for (const kind of KINDS) {
    const recorded = new Map();
    for (const [file, value] of Object.entries(ledger[kind])) {
      if (kind === '文件') recorded.set(file, value);
      else for (const [name, number] of Object.entries(value)) recorded.set(`${file}\0${name}`, number);
    }
    for (const [key, { value: now, line }] of found[kind]) {
      const label = where(kind, key, line);
      const before = recorded.get(key);
      if (before === undefined) {
        violations.push(`${label} 有 ${now} ${UNIT[kind]}，超过 ${LIMITS[kind]}：${HINT[kind]}（${SQUEEZE}）`);
      } else if (now > before) {
        violations.push(`${label} 有 ${now} ${UNIT[kind]}，比旧账记的 ${before} 多：旧账只许减，先${HINT[kind]}再加（${SQUEEZE}）`);
      } else if (now < before) {
        violations.push(`${label} 降到 ${now} ${UNIT[kind]}了：把 ${LEDGER}「${kind}」栏里它的数从 ${before} 改成 ${now}`);
      }
    }
    for (const [key, before] of recorded) {
      if (!found[kind].has(key)) {
        violations.push(`${where(kind, key)} 已经不超 ${LIMITS[kind]} ${kind === '嵌套' ? '层' : '条'}（或找不到了）：从 ${LEDGER}「${kind}」栏删掉这条（原来记 ${before}）；只是改了名字、挪了位置的，把旧账里的名字改成新的`);
      }
    }
  }
  return violations;
}

function ledgerSize(ledger) {
  const size = {};
  for (const kind of KINDS) {
    size[kind] = kind === '文件' ? Object.keys(ledger[kind]).length
      : Object.values(ledger[kind]).reduce((sum, names) => sum + Object.keys(names).length, 0);
  }
  return size;
}

async function main(files) {
  const root = path.join(__dirname, '..');
  const parseAst = await loadParser(root);
  for (const file of files) {
    const measured = measureSource(fs.readFileSync(path.resolve(file), 'utf8'), file, parseAst);
    console.log(`${file}：${measured.statements} 条语句（线 ${LIMITS.文件}）`);
    for (const record of measured.functions) {
      if (record.name === TOP) continue;
      if (record.statements > LIMITS.函数 || record.depth > LIMITS.嵌套) console.log(`  :${record.line} ${record.name}：${record.statements} 条、${record.depth} 层（线 ${LIMITS.函数} 条、${LIMITS.嵌套} 层）`);
    }
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { LIMITS, LEDGER, TOP, loadParser, productFiles, measureSource, measureRepo, loadLedger, readLedger, compare, ledgerSize };
