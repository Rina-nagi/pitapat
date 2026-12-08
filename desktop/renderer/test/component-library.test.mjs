import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { buildSync, transformSync } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseAst } from 'vite';
import { cssRules } from './theme-contract.mjs';

const require = createRequire(import.meta.url);
const page = new URL('../src/ComponentLibrary.jsx', import.meta.url);
const manifest = new URL('./component-library-components.mjs', import.meta.url);
const srcPath = realpathSync(fileURLToPath(new URL('../src', import.meta.url)));
const identifier = /^[A-Za-z_$][\w$]*$/;

async function readComponents(load = () => import(manifest.href)) {
  try {
    const { default: entries } = await load();
    if (!Array.isArray(entries) || !entries.length) throw Error('组件名单为空');
    const result = new Map();
    for (const { name, file, exported } of entries) {
      assert.ok(typeof name === 'string' && identifier.test(name), '组件名无效');
      assert.ok(typeof file === 'string' && /^src\/[\w/-]+\.jsx$/.test(file), `${name} 缺少 src/ 文件`);
      assert.ok(typeof exported === 'string' && identifier.test(exported), `${name} 缺少导出名`);
      assert.ok(!result.has(name), `${name} 重复登记`);
      const source = realpathSync(fileURLToPath(new URL(`../${file}`, import.meta.url)));
      assert.ok(source.startsWith(srcPath + (process.platform === 'win32' ? '\\' : '/')), `${file} 不在 src/ 内`);
      result.set(name, { source, exported });
    }
    return result;
  } catch (error) {
    throw Error(`共用组件名单读坏：${error.message}`, { cause: error });
  }
}

function* jsxCalls(node) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'CallExpression' && node.callee.name === 'jsx') yield node;
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) for (const item of child) yield* jsxCalls(item);
    else yield* jsxCalls(child);
  }
}

function loadLibrary(source) {
  const { outputFiles: [bundle] } = buildSync({
    stdin: { contents: `${source}\nexport { buttonVariants, buttonSizes } from './Button.jsx';`, loader: 'jsx', sourcefile: fileURLToPath(page), resolveDir: srcPath },
    bundle: true, platform: 'node', format: 'cjs', write: false,
    external: ['react', 'react-dom'], loader: { '.css': 'empty' }, define: { 'import.meta.env': '{"DEV":false}' },
  });
  const module = { exports: {} };
  runInNewContext(bundle.text, { module, exports: module.exports, require });
  return module.exports;
}

function checkLibrary(components, source) {
  const markup = renderToStaticMarkup(React.createElement(loadLibrary(source).default));
  const rendered = new Set();
  for (const [, name] of markup.matchAll(/<section\b[^>]*\sdata-component="([^"]*)"[^>]*>/g)) {
    assert.ok(components.has(name), `组件库有未登记的格：${name || '未命名'}`);
    assert.ok(!rendered.has(name), `组件库重复展示：${name}`);
    rendered.add(name);
  }
  for (const name of components.keys()) assert.ok(rendered.has(name), `缺 ${name}：在组件库里加一格`);

  const ast = parseAst(transformSync(source, { loader: 'jsx', jsxFactory: 'jsx' }).code);
  const imports = new Map();
  for (const node of ast.body) {
    if (node.type !== 'ImportDeclaration' || !node.source.value.startsWith('.')) continue;
    for (const specifier of node.specifiers) {
      const exported = specifier.type === 'ImportDefaultSpecifier' ? 'default' : specifier.imported?.name;
      imports.set(specifier.local.name, { file: node.source.value, exported });
    }
  }
  const cells = new Map();
  for (const call of jsxCalls(ast)) {
    const [tag, props, ...children] = call.arguments;
    if (tag.name !== 'LibraryCell') continue;
    const name = props.properties.find(property => property.key?.name === 'name')?.value?.value;
    assert.ok(components.has(name), `组件库有未登记的格：${name ?? '未命名'}`);
    assert.ok(!cells.has(name), `组件库重复展示：${name}`);
    cells.set(name, children);
  }
  for (const [name, { source, exported }] of components) {
    const cell = cells.get(name);
    assert.ok(cell, `${name} 的格必须能核对产品组件来源`);
    const realImport = [...imports].find(([, entry]) => entry.exported === exported && entry.file.endsWith('.jsx') && realpathSync(fileURLToPath(new URL(entry.file, page))) === source);
    assert.ok(realImport, `${name} 必须从 src/ 的产品文件引入`);
    assert.ok(cell.some(child => [...jsxCalls(child)].some(call => call.arguments[0]?.name === realImport[0])), `${name} 的格必须实际展示产品组件`);
  }
}

const readPage = () => readFileSync(page, 'utf8');

test('共用组件名单上的每一项各有一格，示例用 src/ 的真组件', async () => {
  checkLibrary(await readComponents(), readPage());
});

test('CloseButton 保留原生关闭键并透传调用方属性', () => {
  const { CloseButton } = loadLibrary(`${readPage()}\nexport { default as CloseButton } from './CloseButton.jsx';`);
  const ref = { current: null }, iconSize = 12;
  let clicked = 0;
  const props = { ref, iconSize, className: 'remove-file', disabled: true, title: '移除文件', 'aria-label': '移除文件', onClick() { clicked++; } };
  const button = CloseButton(props);
  assert.equal(button.type, 'button'); assert.equal(button.props.type, 'button');
  assert.deepEqual(button.props.className.split(/\s+/), ['close-button', 'remove-file']);
  for (const key of ['ref', 'disabled', 'title', 'aria-label', 'onClick']) assert.equal(button.props[key], props[key]);
  assert.equal(button.props.children.props.name, 'close'); assert.equal(button.props.children.props.size, iconSize);
  const enabled = CloseButton({ iconSize, onClick: props.onClick });
  assert.equal(enabled.props.className, 'close-button'); enabled.props.onClick(); assert.equal(clicked, 1);
});

test('组件库关闭键用真组件展示正常、悬停、键盘焦点、禁用四态', () => {
  const markup = renderToStaticMarkup(React.createElement(loadLibrary(readPage()).default));
  const cell = markup.split('data-component="CloseButton"')[1]?.split('</section>')[0];
  assert.ok(cell);
  const buttons = [...cell.matchAll(/<button\b([^>]*)>/g)].map(([, attributes]) => attributes);
  assert.deepEqual(buttons.map(attributes => attributes.match(/data-button-preview="([^"]+)"/)?.[1]), ['normal', 'hover', 'focus', 'disabled']);
  for (const attributes of buttons) { assert.match(attributes, /class="close-button"/); assert.doesNotMatch(attributes, /ui-icon-button/); }
  assert.match(buttons.at(-1), /\bdisabled=""/);
});

test('共用状态的三个样例暴露正确的读屏角色', () => {
  const html = renderToStaticMarkup(React.createElement(loadLibrary(readPage()).default));
  for (const [name, role] of [['LoadingState', 'status'], ['EmptyState', 'status'], ['ErrorState', 'alert']]) {
    const cell = html.split(`data-component="${name}"`)[1]?.split('</section>')[0];
    assert.match(cell, new RegExp(`<p[^>]* role="${role}">[^<]+</p>`));
  }
});

test('删掉一格报组件名和补格提示，把示例换成原生标签也会红', async () => {
  const components = await readComponents();
  const source = readPage();
  assert.throws(() => checkLibrary(components, source.replace(/<LibraryCell name="Grid"[\s\S]*?<\/LibraryCell>/, '')), /缺 Grid：在组件库里加一格/);
  const nativeGrid = source.replace(/<Grid gap="2" className="component-library-grid-demo">([\s\S]*?)<\/Grid>/, '<div className="component-library-grid-demo">$1</div>');
  assert.notEqual(nativeGrid, source);
  assert.throws(() => checkLibrary(components, nativeGrid), /Grid 的格必须实际展示产品组件/);
});

test('默认关的分支不算已经展示一格', async () => {
  const components = await readComponents();
  const source = readPage();
  const conditional = source.replace(/<LibraryCell name="Grid"[\s\S]*?<\/LibraryCell>/, '{offExample && ($&)}');
  assert.notEqual(conditional, source);
  assert.throws(() => checkLibrary(components, conditional), /缺 Grid：在组件库里加一格/);
});

test('每种共用按钮每档各一格，真按钮在默认页展示五态', () => {
  const { default: Library, buttonVariants, buttonSizes } = loadLibrary(readPage());
  const markup = renderToStaticMarkup(React.createElement(Library));
  const samples = new Map();
  for (const [, kind, content] of markup.matchAll(/<section\b[^>]*\bdata-button-sample="([^"]+)"[^>]*>([\s\S]*?)<\/section>/g)) {
    assert.ok(!samples.has(kind), `${kind} 重复展示`);
    samples.set(kind, content);
  }
  for (const variant of [...buttonVariants, 'icon']) for (const size of buttonSizes) {
    const kind = `${variant}/${size}`;
    const sample = samples.get(kind);
    assert.ok(sample, `缺 ${kind} 的样格`);
    assert.match(sample, /<p>[^<]+<\/p>[\s\S]*<code>[^<]+<\/code>/, `${kind} 缺说明或示例代码`);
    const states = [...sample.matchAll(/<button\b([^>]*)>/g)].map(([, attrs]) => {
      assert.ok(attrs.includes(`data-size="${size}"`), `${kind} 展示的尺寸不对`);
      assert.ok(variant === 'icon' ? attrs.includes('data-ui-control="icon-button"') : attrs.includes(`data-variant="${variant}"`));
      return attrs.match(/\bdata-button-preview="([^"]+)"/)?.[1];
    });
    assert.deepEqual(states, ['normal', 'hover', 'active', 'disabled', 'focus'], `${kind} 未展示五态`);
    samples.delete(kind);
  }
  assert.equal(samples.size, 0, '出现未登记的按钮样格');
});

function checkFontLevels(source, css) {
  const levels = new Set(cssRules(css).filter(rule => rule.selectors.includes(':root')).flatMap(rule => rule.declarations.filter(declaration => declaration.property.startsWith('--font-')).map(declaration => declaration.property.slice('--font-'.length))));
  const markup = renderToStaticMarkup(React.createElement(loadLibrary(source).default));
  const rendered = new Set();
  for (const [, level, content] of markup.matchAll(/<div\b[^>]*\bdata-font-level="([^"]+)"[^>]*>([\s\S]*?)<\/div>/g)) {
    assert.ok(!rendered.has(level), `文字几级重复：${level}`);
    rendered.add(level);
    assert.ok(content.includes(`--font-${level}`), `${level} 没有展示变量名`);
    assert.match(content, new RegExp(`style="[^\"]*font:var\\(--font-${level}\\)/var\\(--line-${level}\\)`), `${level} 示例没有用对应字阶排字`);
  }
  assert.deepEqual([...rendered].sort(), [...levels].sort(), '文字几级须逐级对应theme.css :root的--font-*');
}

test('文字几级实际排齐主题所有字阶，少排一级或主题多一级都红', () => {
  const source = readPage(), theme = readFileSync(new URL('../src/theme.css', import.meta.url), 'utf8');
  checkFontLevels(source, theme);
  const missing = source.replace(/^  \['aux', [^\n]+\n/m, '');
  assert.notEqual(missing, source);
  assert.throws(() => checkFontLevels(missing, theme), /文字几级须逐级对应/);
  assert.throws(() => checkFontLevels(source, theme.replace(':root {', ':root {\n--font-x:1rem;')), /文字几级须逐级对应/);
});

test('共用组件名单缺失、读坏或为空时明说读坏', async () => {
  await assert.rejects(readComponents(() => import(`${manifest.href}.missing`)), /共用组件名单读坏/);
  await assert.rejects(readComponents(() => ({ default: [{ name: 'Grid', file: 'src/NotThere.jsx', exported: 'Grid' }] })), /共用组件名单读坏.*NotThere/);
  await assert.rejects(readComponents(() => ({ default: [] })), /共用组件名单读坏.*为空/);
});
