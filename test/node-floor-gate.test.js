'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire, SourceMap } = require('node:module');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const desktop = createRequire(path.join(ROOT, 'desktop/package.json'));
const { transformSync } = desktop('esbuild');
const { parseAst } = desktop('rollup/parseAst');
const WORKFLOW = '.github/workflows/windows-check.yml';
const SINCE = '22.20 / 24.3';

const parts = version => version.split('.').map(Number);
const hasMockProperty = version => {
  const [major, minor] = parts(version);
  return major === 22 ? minor >= 20 : major === 24 ? minor >= 3 : major > 24;
};

function pins(text) {
  const env = /^\s*WINDOWS_CHECK_NODE:\s*'(\d+\.\d+\.\d+)'\s*$/m.exec(text);
  assert.ok(env, `${WORKFLOW} 里读不出 WINDOWS_CHECK_NODE`);
  const written = [...text.matchAll(/^\s*node-version:\s*['"]?(\d+\.\d+\.\d+)/gm)].map(match => match[1]);
  return [...new Set([env[1], ...written])];
}
const lacking = text => pins(text).filter(version => !hasMockProperty(version));

function sources(root) {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '*.js', '*.cjs', '*.mjs', '*.jsx', '*.ts', '*.tsx'],
    { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
  return listed.split('\0').filter(file => file && !file.includes('node_modules/') && fs.existsSync(path.join(root, file)))
    .map(file => ({ file, source: fs.readFileSync(path.join(root, file), 'utf8') }));
}

const keyOf = (computed, key) => !computed ? key.name ?? String(key.value)
  : key.type === 'Literal' ? String(key.value)
  : key.type === 'TemplateLiteral' && key.expressions.length === 0 ? key.quasis[0].value.cooked
  : undefined;
const bare = node => node?.type === 'ChainExpression' ? node.expression : node;
const isMock = node => {
  const target = bare(node);
  return target?.type === 'Identifier' ? target.name === 'mock'
    : target?.type === 'MemberExpression' && keyOf(target.computed, target.property) === 'mock';
};

function* nodes(node) {
  if (!node?.type) return;
  yield node;
  for (const child of Object.values(node)) for (const item of [child].flat()) yield* nodes(item);
}

function* mockReads(ast) {
  for (const node of nodes(ast)) {
    if (node.type === 'MemberExpression' && isMock(node.object)) yield { at: node.property, key: keyOf(node.computed, node.property) };
    const [pattern, from] = node.type === 'VariableDeclarator' ? [node.id, node.init] : node.type === 'AssignmentExpression' ? [node.left, node.right] : [];
    if (pattern?.type === 'ObjectPattern' && isMock(from)) {
      for (const entry of pattern.properties) if (entry.type === 'Property') yield { at: entry.key, key: keyOf(entry.computed, entry.key) };
    }
  }
}

function scan({ file, source }, without) {
  const loader = file.endsWith('.tsx') ? 'tsx' : file.endsWith('.ts') ? 'ts' : 'jsx';
  const { code, map } = transformSync(source, { sourcefile: file, loader, sourcemap: 'external' });
  if (!code.includes('mock')) return [];
  const sourceMap = new SourceMap(JSON.parse(map));
  return [...mockReads(parseAst(code, { allowReturnOutsideFunction: true }))].filter(read => read.key === 'property').map(({ at }) => {
    const before = code.slice(0, at.start).split('\n');
    const line = sourceMap.findEntry(before.length - 1, before.at(-1).length).originalLine;
    assert.ok(Number.isInteger(line), `${file} 定位不到用 mock 的那一行`);
    return `${file}:${line + 1} 用了 mock.property（Node ${SINCE} 起才有，windows-check 跑的是 ${without}）：先存原值、赋上替身，t.after 里放回（界面测试用 dom-harness 的 replaceGlobal）`;
  });
}

const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('no source reads mock.property while windows-check pins a Node without it', () => {
  const without = lacking(read(WORKFLOW));
  if (without.length === 0) return;
  const issues = sources(ROOT).flatMap(entry => scan(entry, without.join('、')));
  assert.deepEqual(issues, [], issues.join('\n'));
});

test('a pinned Node still lacks mock.property; once every pin has it this gate retires', () => {
  const workflow = read(WORKFLOW);
  assert.ok(lacking(workflow).length > 0, `windows-check 钉的 ${pins(workflow).join('、')} 都有 mock.property，这道门可以删了`);
});

test('the gate reports every way of reaching mock.property by file and line, and skips comments, strings, other objects and keys it cannot read', () => {
  const lines = [
    ['// t.mock.property(globalThis, "Image", Fake) is missing on Node 22.19'],
    ["const note = 'mock.property(globalThis)';"],
    ['test("x", t => {'],
    ["  t.mock.property(globalThis, 'Image', Fake);", '用了'],
    ["  mock . property (globalThis, 'x', 1);", '用了'],
    ["  t.mock['property'](globalThis, 'y', 2);", '用了'],
    ["  t.mock.property /* temporary observer */ (globalThis, 'Image', undefined);", '用了'],
    ['  t.mock'],
    ["    .property(globalThis, 'z', 3);", '用了'],
    ["  t.mock.property.call(t.mock, globalThis, 'w', 4);", '用了'],
    ['  const { property } = t.mock;', '用了'],
    ["  t['mock'][`property`](globalThis, 'v', 5);", '用了'],
    ["  t.m\\u006fck.property(globalThis, 's', 7);", '用了'],
    ["  t.mock[name](globalThis, 'u', 6);"],
    ["  const method = 'fn'; t.mock[method](() => 5)();"],
    ["  t.mock.method(globalThis, 'z');"],
    ["  schema.property('name');"],
    ['  const holder = { schema: { property(value) { return value; } } }; const key = "schema";'],
    ['  holder[key].property(1);'],
    ['});'],
  ];
  const found = issues => issues.map(issue => issue.split(' ').slice(0, 2).join(' '));
  const expected = (file, list) => list.flatMap(([, kind], i) => kind ? [`${file}:${i + 1} ${kind}`] : []);
  assert.deepEqual(found(scan({ file: 'desktop/renderer/test/a.test.mjs', source: lines.map(([text]) => text).join('\n') }, '22.19.0')),
    expected('desktop/renderer/test/a.test.mjs', lines));
  const holderNamedMock = 'const holder = { schema: { property(value) { return value; } } }; const mock = "schema";\nholder[mock].property(1);';
  assert.deepEqual(scan({ file: 'test/b.test.cjs', source: holderNamedMock }, '22.19.0'), []);
  const jsx = scan({ file: 'desktop/renderer/test/c.test.jsx', source: 'const a = <div />;\n\nt.mock.property(globalThis, "x", 1);' }, '22.19.0');
  assert.deepEqual(found(jsx), ['desktop/renderer/test/c.test.jsx:3 用了']);
  const topLevelReturn = scan({ file: 'test/fixtures/d.js', source: 'if (process.argv[2]) return;\nt.mock.property(globalThis, "x", 1);' }, '22.19.0');
  assert.deepEqual(found(topLevelReturn), ['test/fixtures/d.js:2 用了']);
});

test('an unreadable pin fails, and the gate stays while any pinned Node lacks mock.property', () => {
  assert.throws(() => lacking("env:\n  WINDOWS_CHECK_NODE: ${{ inputs.node }}\n"), /读不出 WINDOWS_CHECK_NODE/);
  assert.deepEqual(lacking("env:\n  WINDOWS_CHECK_NODE: '22.19.0'\n"), ['22.19.0']);
  const workflow = (env, written) => `env:\n  WINDOWS_CHECK_NODE: '${env}'\njobs:\n  a:\n    steps:\n      - with:\n          node-version: '${written}'\n      - with:\n          node-version: \${{ env.WINDOWS_CHECK_NODE }}\n`;
  assert.deepEqual(lacking(workflow('22.20.0', '22.19.0')), ['22.19.0']);
  assert.deepEqual(lacking(workflow('22.18.0', '22.19.0')), ['22.18.0', '22.19.0']);
  assert.deepEqual(lacking(workflow('23.11.1', '22.20.0')), ['23.11.1']);
  assert.deepEqual(lacking(workflow('24.2.0', '22.20.0')), ['24.2.0']);
  assert.deepEqual(lacking(workflow('22.20.0', '24.3.0')), []);
  for (const [version, has] of [['22.19.0', false], ['22.20.0', true], ['22.22.1', true], ['23.11.1', false], ['24.2.0', false], ['24.3.0', true], ['25.9.0', true]]) {
    assert.equal(hasMockProperty(version), has, version);
  }
});
