const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire, SourceMap } = require('node:module');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');

const repo = path.join(__dirname, '..');
const root = path.join(repo, 'desktop/renderer');
const desktop = createRequire(path.join(root, '../package.json'));
const { transformSync } = desktop('esbuild');
const { parseAst } = desktop('rollup/parseAst');
const shared = 'src/imeComposition.js';
const hint = '请用 src/imeComposition.js 的 isComposing / holdComposingEnter';
const sourcePattern = /^(src|mobile)\/(?:[\w.-]+\/)*[\w.-]+\.(?:jsx?|mjs|cjs|tsx?)$/;
const read = file => new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(path.join(root, file)));

function* sources(dir) {
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) yield* sources(file);
    else if (sourcePattern.test(file) && file !== shared) yield file;
  }
}

function* walk(node) {
  if (!node || typeof node !== 'object') return;
  if (node.type) yield node;
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const child of value) yield* walk(child);
    else if (value?.type) yield* walk(value);
  }
}

const imeName = node => (node?.type === 'Literal' && node.value === 'isComposing') || (node?.type === 'TemplateLiteral' && !node.expressions.length && node.quasis[0].value.cooked === 'isComposing');
const named = (key, computed) => (!computed && key?.type === 'Identifier' && key.name === 'isComposing') || imeName(key);
const imeCode = node => node?.type === 'Literal' && (node.value === 229 || node.value === '229');

function composing(node) {
  if (node.type === 'MemberExpression') return named(node.property, node.computed);
  if (node.type === 'Property' && node.parent === 'ObjectPattern') return named(node.key, node.computed);
  if (node.type === 'BinaryExpression') return imeCode(node.left) || imeCode(node.right) || imeName(node.left);
  if (node.type === 'ArrayExpression') return node.elements.some(imeCode);
  if (node.type === 'CallExpression' || node.type === 'NewExpression') return node.arguments.some(arg => imeCode(arg) || imeName(arg));
  return node.type === 'SwitchCase' && imeCode(node.test);
}

function violations(text, file) {
  const loader = file.endsWith('.tsx') ? 'tsx' : file.endsWith('.ts') ? 'ts' : 'jsx';
  const { code, map } = transformSync(text, { sourcefile: file, loader, sourcemap: 'external' });
  const sourceMap = new SourceMap(JSON.parse(map));
  const ast = parseAst(code);
  for (const node of walk(ast)) if (node.type === 'ObjectPattern') for (const prop of node.properties) prop.parent = 'ObjectPattern';
  const findings = [];
  for (const node of walk(ast)) {
    if (!composing(node)) continue;
    const location = code.slice(0, node.start).split('\n');
    const line = sourceMap.findEntry(location.length - 1, location.at(-1).length).originalLine;
    assert.ok(Number.isInteger(line), `${file} 无法定位组字判断`);
    findings.push(`${file}:${line + 1} ${hint}`);
  }
  return [...new Set(findings)];
}

test('the shared composition check exists and exports both helpers', async () => {
  let helpers;
  try { helpers = await import(pathToFileURL(path.join(root, shared)).href); } catch (error) { assert.fail(`共用件读坏：${shared} ${error.message}`); }
  for (const name of ['isComposing', 'holdComposingEnter']) assert.equal(typeof helpers[name], 'function', `共用件读坏：${shared} 没有导出 ${name}`);
});

test('renderer code outside the shared file never checks composition itself', () => {
  const problems = [];
  for (const file of [...sources('src'), ...sources('mobile')]) problems.push(...violations(read(file), file));
  assert.deepEqual(problems, []);
});

test('the gate catches every way the old code checked composition, and ignores comments', () => {
  const code = [
    'const keyDown = event => { if (event.nativeEvent.isComposing) return; };',
    'const stop = event.nativeEvent?.isComposing || event.keyCode === 229;',
    'if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) send();',
    'if (229 !== event.which) send();',
    'const busy = event["isComposing"];',
    'const { isComposing } = event.nativeEvent;',
    'switch (event.keyCode) { case 229: break; }',
    'if (event.keyCode >= 229 && event.keyCode <= 229) send();',
    'if ([229].includes(event.keyCode) || new Set([229]).has(event.which)) send();',
    'if (codes.indexOf(229) >= 0 || String(event.keyCode) === "229") send();',
    'const held = Reflect.get(event, "isComposing") || ("isComposing" in event) || event[`isComposing`];',
    'const { ["isComposing"]: busyKey } = event;',
    '// event.nativeEvent.isComposing || event.keyCode === 229',
    'const width = 229;',
    'const box = { width: 229, label: "isComposing" };',
    'if (!isComposing(event)) send();',
  ].join('\n');
  assert.deepEqual(violations(code, 'src/probe.jsx'), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(line => `src/probe.jsx:${line} ${hint}`));
});
