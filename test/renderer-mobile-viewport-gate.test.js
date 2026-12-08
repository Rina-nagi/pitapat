const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire, SourceMap } = require('node:module');
const path = require('node:path');
const test = require('node:test');

const renderer = path.resolve(__dirname, '../desktop/renderer');
const desktop = createRequire(path.join(renderer, '../package.json'));
const { transformSync } = desktop('esbuild');
const { parseAst } = desktop('rollup/parseAst');
const owner = 'mobile/mobileViewport.js';
const viewportName = 'visualViewport';
const read = file => new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(path.join(renderer, file)));

function* sourceFiles(directory) {
  for (const entry of fs.readdirSync(path.join(renderer, directory), { withFileTypes: true })) {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory()) yield* sourceFiles(file);
    else if (/\.(?:[cm]?[jt]s|[jt]sx|html)$/.test(file)) yield file;
  }
}

function* walk(node) {
  yield node;
  for (const child of Object.values(node).flat()) {
    if (typeof child?.type === 'string') yield* walk(child);
  }
}

function namesViewport(node) {
  if (node.type === 'Identifier' || node.type === 'JSXIdentifier') return node.name === viewportName;
  if (node.type === 'Literal') return node.value === viewportName;
  return node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis[0].value.cooked === viewportName;
}

function parseSource(text, file) {
  const loader = file.endsWith('.tsx') ? 'tsx' : /\.[cm]?ts$/.test(file) ? 'ts' : 'jsx';
  const { code, map } = transformSync(text, {
    sourcefile: file, loader, jsx: 'preserve', sourcemap: 'external', treeShaking: false,
  });
  return { ast: parseAst(code, { jsx: true }), code, map: new SourceMap(JSON.parse(map)) };
}

function viewportLines(text, file) {
  if (file.endsWith('.html')) {
    return text.split('\n').flatMap((line, index) => /\bvisualViewport\b/.test(line) ? [index + 1] : []);
  }
  const { ast, code, map } = parseSource(text, file);
  const lines = new Set();
  for (const node of walk(ast)) {
    if (!namesViewport(node)) continue;
    const position = code.slice(0, node.start).split('\n');
    const { originalLine } = map.findEntry(position.length - 1, position.at(-1).length);
    assert.ok(Number.isInteger(originalLine), `${file} 无法定位视口读取`);
    lines.add(originalLine + 1);
  }
  return [...lines];
}

function checkOwner() {
  const label = `视口模块名单读坏：desktop/renderer/${owner}`;
  let ast;
  try {
    ast = parseSource(read(owner), owner).ast;
  } catch (error) {
    assert.fail(`${label}: ${error.code ?? error.message}`);
  }
  assert.ok([...walk(ast)].some(node => node.type === 'MemberExpression' && namesViewport(node.property)), `${label} 没有视口入口`);
}

test('只准手机视口模块读取 visualViewport，模块名单读坏也失败', () => {
  checkOwner();
  const violations = [];
  for (const directory of ['src', 'mobile']) {
    for (const file of sourceFiles(directory)) {
      if (file === owner) continue;
      for (const line of viewportLines(read(file), file)) violations.push(`desktop/renderer/${file}:${line} 请用 ${owner}`);
    }
  }
  assert.deepEqual(violations, []);
});

test('注释不算视口读取，属性、解构、字符串和全局名须定位到原行', () => {
  const sample = [
    '// visualViewport',
    'const view = <div>{/* visualViewport */}</div>;',
    'window?.visualViewport?.addEventListener("resize", onResize);',
    'const { visualViewport: viewport } = window;',
    'window["visualViewport"];',
    'window[`visualViewport`];',
    'const viewportHeight = visualViewport.height;',
    'const nearName = "visualViewportHeight"; /* visualViewport */',
  ].join('\n');
  assert.deepEqual(viewportLines(sample, 'mobile/example.jsx'), [3, 4, 5, 6, 7]);
});
