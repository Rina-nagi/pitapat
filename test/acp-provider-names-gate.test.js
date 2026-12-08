const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { loadParser, productFiles } = require('./code-length');
const { ACP_PROVIDERS } = require('../kit/acp-providers.mjs');

const root = path.join(__dirname, '..');
const ledger = 'test/fixtures/acp-provider-names-legacy.tsv';
const owner = '收进各家 ACP 描述的单换';
const hint = '通用代码不许写死哪家 ACP：事实读 kit/acp-providers.mjs 的描述';
const scanned = /^(?:src|bin|kit|desktop\/main|desktop\/renderer\/src)\//;
const SOURCE = /\.(js|cjs|mjs|jsx)$/;
const KINDS = new Set(['string', 'name']);
// The description tables name families by definition; a family's own files (the
// path carries its id or command) hold its facts — both stay off the gate.
const EXEMPTIONS = new Set(['kit/acp-providers.mjs', 'src/lib/acp-providers.js']);
let parseAst;

test.before(async () => {
  parseAst = await loadParser(root);
});

const read = (file, base = root) => fs.readFileSync(path.join(base, file), 'utf8');

function familyWords() {
  const words = [];
  for (const [id, description] of Object.entries(ACP_PROVIDERS)) {
    words.push(id, description.name, description.command);
  }
  return words;
}

function bannedWords() {
  return [...familyWords(), ...Object.values(ACP_PROVIDERS).flatMap(row => row.modelsWithoutImages || [])];
}

function exempted(file) {
  if (EXEMPTIONS.has(file)) return true;
  return familyWords().some((word) => file.toLowerCase().includes(word.toLowerCase()));
}

function readLedger(load = read) {
  try {
    const rows = new Map(), text = load(ledger).replaceAll('\r\n', '\n').replace(/\n$/, '');
    for (const [i, row] of (text ? text.split('\n') : []).entries()) {
      const [file, kind, count, assignee, ...extra] = row.split('\t'), key = `${file}\t${kind}`;
      if (!scanned.test(file) || !SOURCE.test(file) || !KINDS.has(kind) || exempted(file)
          || !/^[1-9]\d*$/.test(count) || !Number.isSafeInteger(Number(count)) || assignee !== owner || extra.length || rows.has(key)) {
        throw Error(`第 ${i + 1} 行不是有效的唯一旧账`);
      }
      rows.set(key, Number(count));
    }
    return rows;
  } catch (error) { throw Error(`${ledger} 旧账读坏：${error.message}`, { cause: error }); }
}

function tokensOf(ast) {
  const tokens = [];
  const seen = new Set();
  const visit = (node) => {
    if (node && typeof node === 'object' && node.type) {
      if (seen.has(node)) return;
      seen.add(node);
    }
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'Literal') {
      if (typeof node.value === 'string') tokens.push({ kind: 'string', text: node.value });
      else if (node.regex) tokens.push({ kind: 'string', text: `${node.regex.pattern}${node.regex.flags}` });
    } else if (node.type === 'TemplateElement') {
      tokens.push({ kind: 'string', text: node.value?.cooked ?? node.value?.raw ?? '' });
    } else if (node.type === 'JSXText') {
      tokens.push({ kind: 'string', text: node.value });
    } else if (node.type === 'Identifier' || node.type === 'JSXIdentifier' || node.type === 'PrivateIdentifier') {
      tokens.push({ kind: 'name', text: node.name });
    }
    if (['Property', 'PropertyDefinition', 'MethodDefinition'].includes(node.type)
        && node.key?.type === 'Literal') {
      tokens.push({ kind: 'name', text: String(node.key.value) });
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'regex') continue;
      // 属性/方法的键：标识符键按名字类走通用遍历，带引号的键上面已记，不再当正文扫一遍。
      if (key === 'key' && ['Property', 'PropertyDefinition', 'MethodDefinition'].includes(node.type)
          && node.key?.type === 'Literal') continue;
      if (Array.isArray(value)) for (const item of value) visit(item);
      else visit(value);
    }
  };
  visit(ast);
  return tokens;
}

function scan(code, file) {
  let ast;
  try {
    ast = parseAst(code, { jsx: true, allowReturnOutsideFunction: true });
  } catch (error) { throw Error(`${file}：牌子名门扫描读坏：${error.message}`, { cause: error }); }
  const words = bannedWords().map((word) => word.toLowerCase());
  const banned = (text) => typeof text === 'string' && words.some((word) => text.toLowerCase().includes(word));
  const found = [];
  for (const { kind, text } of tokensOf(ast)) {
    if (banned(text)) found.push(kind);
  }
  return found;
}

function scanRepo(base) {
  const files = productFiles(base).filter((file) => scanned.test(file) && SOURCE.test(file) && !exempted(file));
  return collect(files, (file) => read(file, base));
}

function collect(files, load) {
  const actual = new Map();
  for (const file of files) for (const kind of scan(load(file), file)) {
    const key = `${file}\t${kind}`;
    actual.set(key, (actual.get(key) ?? 0) + 1);
  }
  return actual;
}

function compare(actual, allowed) {
  const issues = [];
  for (const key of new Set([...actual.keys(), ...allowed.keys()])) {
    const [file, kind] = key.split('\t'), count = actual.get(key) ?? 0, limit = allowed.get(key) ?? 0;
    if (count > limit) issues.push(`${file} ${kind}（实际 ${count} / 旧账 ${limit}）；${hint}`);
    if (count < limit) issues.push(`${file} ${kind} 的旧账已减少（实际 ${count} / 旧账 ${limit}）；请同步删减旧账`);
  }
  return issues.sort();
}

test('通用文件不出现哪家 ACP 的牌子名，已经收掉的也从旧账删掉', () => {
  const issues = compare(scanRepo(root), readLedger());
  assert.equal(issues.join('\n'), '');
});

test('该红该绿的形状：独立小源码文件走门扫文件的入口，字面串、模板串、JSX 正文、JSX 属性名、JSX 元素名、私有字段名、属性名、引号键都拦；注释不算；账上加一处就红；账多记也红', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-gate-proof-'));
  const write = (rel, text) => {
    const target = path.join(base, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  const HIT = [
    `const cli = 'kiro-cli';`,
    'const text = `launch kiro-cli acp`;',
    `const obj = { kiro: true, other: 1 };`,
    `const quoted = { 'kiro': 2 };`,
    `const named = {}; named.kiro = 3;`,
    `const pattern = /kiro/;`,
    `// kiro 写在注释里不算`,
    `/* Kiro 块注释也不算 */`,
    `const doc = "not the cli itself";`,
  ].join('\n');
  try {
    execFileSync('git', ['init', '-q'], { cwd: base });
    write('src/hit.js', HIT);
    write('src/jsx-text.jsx', 'export default function Row() {\n  return <p>Kiro 登录</p>;\n}\n');
    write('src/jsx-attr.jsx', 'const view = <Row kiro={true} />;\n');
    write('src/jsx-element.jsx', 'const view = <Kiro />;\n');
    write('src/private.js', 'class Row { #kiro = true; }\n');
    write('src/clean.js', [
      `const launcher = 'agent-cli';`,
      `const obj = { provider: true };`,
      `// kiro 只在注释里`,
    ].join('\n'));

    write('src/model.js', [
      `const model = 'amazon-ergo';`,
      'const template = `model: amazon-ergo`;',
      `function chosen() { return { model: 'amazon-ergo' }; }`,
      `const both = flag ? 'amazon-ergo' : 'amazon-ergo';`,
      `const pattern = /amazon-ergo/;`,
      `// amazon-ergo 只在注释里`,
    ].join('\n'));
    write('src/amazon-ergo.js', `const model = 'amazon-ergo';`);
    write('src/similar.js', `const model = 'amazon-nova'; const zero = 0; /* amazon-ergo */`);
    const actual = scanRepo(base);
    assert.equal(actual.get('src/model.js\tstring'), 6, '型号字面串、模板串、函数内嵌对象、条件两臂、正则均拦');
    assert.ok(compare(actual, new Map()).some(line => line.startsWith('src/model.js string')), '通用文件写死型号过门必须红');
    assert.equal(actual.get('src/amazon-ergo.js\tstring'), 1, '型号名不成为文件豁免条件');
    assert.equal(actual.has('src/similar.js\tstring'), false, '相似型号、零和注释放过');
    assert.equal(actual.get('src/hit.js\tstring'), 3, '字面串 + 模板串 + 正则');
    assert.equal(actual.get('src/hit.js\tname'), 3, '标识符键 + 引号键 + 属性名');
    assert.equal(actual.get('src/jsx-text.jsx\tstring'), 1, 'JSX 正文');
    assert.equal(actual.get('src/jsx-attr.jsx\tname'), 1, 'JSX 属性名 kiro');
    assert.equal(actual.get('src/jsx-element.jsx\tname'), 1, 'JSX 元素名 Kiro');
    assert.equal(actual.get('src/private.js\tname'), 1, '私有字段名 #kiro');
    assert.equal(actual.get('src/clean.js\tstring'), undefined);
    assert.equal(actual.get('src/clean.js\tname'), undefined);

    // 旧账按现状记：全绿；加一处字符串就红；账多记也红。
    assert.deepEqual(compare(actual, new Map(actual)), []);
    write('src/hit.js', `${HIT}\nconst again = 'kiro-cli';\n`);
    const more = scanRepo(base);
    assert.ok(compare(more, new Map(actual)).some((line) => line.startsWith('src/hit.js string')),
      '加一处字符串应让门红');
    const overRecorded = new Map(actual);
    overRecorded.set('src/hit.js\tstring', (overRecorded.get('src/hit.js\tstring') ?? 0) + 1);
    assert.ok(compare(actual, overRecorded).some((line) => line.startsWith('src/hit.js string 的旧账已减少')),
      '账多记应让门红');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('旧账读坏、列坏或豁免名单里的文件记账都直接红', () => {
  assert.throws(() => readLedger(() => { throw Error('ENOENT'); }), /旧账读坏.*ENOENT/);
  for (const row of [
    `src/x.js\tstring\t1\t别的人`,
    `src/x.js\tstrings\t1\t${owner}`,
    `kit/acp-providers.mjs\tstring\t1\t${owner}`,
    `src/lib/KiroLogin.js\tstring\t1\t${owner}`,
    `desktop/x.js\tstring\t1\t${owner}`,
    `src/x.js\tstring\t0\t${owner}`,
    `src/x.md\tstring\t1\t${owner}`,
    `src/x.js\tstring\t1\t${owner}\t多一列`,
    `src/x.js\tstring\t1\t${owner}\nsrc/x.js\tstring\t2\t${owner}`,
  ]) assert.throws(() => readLedger(() => row), /旧账读坏.*第 \d 行/, row);
  assert.throws(() => collect(['src/broken.js'], () => 'const x = `'), /src\/broken\.js：牌子名门扫描读坏/);
});
