import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parseAst } from 'vite';
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const closeSymbol = /×|&times;|&#(?:215|x0*d7);/i;

function* astNodes(node) {
  if (!node?.type) return;
  yield node;
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const child of value) yield* astNodes(child);
    else if (value?.type) yield* astNodes(value);
  }
}

function containsClose(node) {
  if (!node?.type) return false;
  if (node.type === 'JSXElement') {
    const opening = node.openingElement;
    if (opening.name.name === 'XIcon' || opening.name.name === 'Icon' && opening.attributes.some(attribute => attribute.type === 'JSXAttribute' && attribute.name.name === 'name' && (attribute.value?.value === 'close' || attribute.value?.expression?.value === 'close'))) return true;
    return node.children.some(containsClose);
  }
  if (node.type === 'TemplateElement') return closeSymbol.test(node.value.raw) || closeSymbol.test(node.value.cooked);
  if (node.type === 'JSXText' || node.type === 'Literal') return typeof node.value === 'string' && closeSymbol.test(node.value);
  return Object.values(node).some(value => Array.isArray(value) ? value.some(containsClose) : value?.type && containsClose(value));
}

function hasCloseClass(value) {
  if (value?.type === 'JSXExpressionContainer') return hasCloseClass(value.expression);
  if (value?.type === 'ConditionalExpression') return hasCloseClass(value.consequent) && hasCloseClass(value.alternate);
  if (value?.type === 'Literal') return typeof value.value === 'string' && value.value.split(/\s+/).includes('close-button');
  if (value?.type === 'TemplateLiteral') return value.quasis.some((part, index) => new RegExp(`${index === 0 ? '(?:^|\\s)' : '\\s'}close-button${part.tail ? '(?:\\s|$)' : '\\s'}`).test(part.value.cooked));
  return false;
}

function unsharedButtons(source) {
  const result = [];
  for (const node of astNodes(parseAst(source, { jsx: true }))) {
    if (node.type !== 'JSXElement' || !['button', 'Button', 'IconButton'].includes(node.openingElement.name.name) || !node.children.some(containsClose)) continue;
    const className = node.openingElement.attributes.findLast(attribute => attribute.type === 'JSXAttribute' && attribute.name.name === 'className')?.value;
    if (node.openingElement.name.name !== 'button' || !hasCloseClass(className)) result.push({ index: node.start });
  }
  return result;
}

function frontendFiles() {
  return ['../src/', '../mobile/'].flatMap(directory => readdirSync(new URL(directory, import.meta.url), { recursive: true }).filter(file => file.endsWith('.jsx')).map(file => directory + file.replaceAll('\\', '/')));
}

function closeButtonIssues(files, readSource) {
  if (!files.length) throw Error('关闭键扫描读坏：一份 JSX 文件都没扫到');
  return files.flatMap(file => {
    try {
      const source = readSource(file);
      return unsharedButtons(source).map(match => `${file}:${source.slice(0, match.index).split('\n').length} 请用 CloseButton；原生关闭键须保留 close-button 类名`);
    } catch (error) { throw Error(`关闭键扫描读坏：${file} ${error.message}`, { cause: error }); }
  });
}

test('every frontend close icon button uses the shared close-button recipe, not status marks', () => {
  assert.deepEqual(closeButtonIssues(frontendFiles(), read), []);
});

test('source guard distinguishes new unshared buttons from status symbols and other icon buttons', () => {
  for (const content of ['×', '&times;', '&#215;', '&#xD7;', '<XIcon size={12} />', '<Icon size={12} name="close" />']) {
    assert.equal(unsharedButtons(`<button onClick={() => close()}>${content}</button>`).length, 1);
    assert.equal(unsharedButtons(`<button className="icon-button close-button" onClick={() => close()}>${content}</button>`).length, 0);
    assert.equal(unsharedButtons(`<span>${content}</span>`).length, 0);
    for (const component of ['Button', 'IconButton']) assert.equal(unsharedButtons(`<${component} className="close-button" aria-label="关闭">${content}</${component}>`).length, 1);
  }
  for (const source of ['<button className="icon-button"><Icon name="back" /></button>', '<IconButton><Icon name="plus" /></IconButton>', '<Button><input name="close" /></Button>', '<Button><Other name="close" /></Button>', 'const snippet = \'<IconButton><Icon name="close" /></IconButton>\';', '<Button>{/* <Icon name="close" /> */}保留正文</Button>', '<IconButton>{`+`}</IconButton>', '<Button title={`×`}>保留正文</Button>']) assert.equal(unsharedButtons(source).length, 0);
  assert.equal(unsharedButtons('<button><span className="close-button">×</span></button>').length, 1);
  assert.equal(unsharedButtons('<button className={extra ? `close-button ${extra}` : "close-button"}><Icon name="close" /></button>').length, 0);
  assert.equal(unsharedButtons('<button className={extra ? "close-button" : "other"}><Icon name="close" /></button>').length, 1);
});

for (const component of ['button', 'Button', 'IconButton']) {
  test(`shared close guard reports template close symbols in ${component}`, () => {
    for (const content of ['{`×`}', '{`${label}×`}', '{`×${label}`}', '<span>{`×`}</span>', '{shown ? `×` : "+"}', '{shown ? "+" : `×`}', '{`\\u00D7`}']) {
      const source = `const prior = null;\nconst view = <${component}>${content}</${component}>;`;
      assert.deepEqual(closeButtonIssues(['fixture.jsx'], () => source), ['fixture.jsx:2 请用 CloseButton；原生关闭键须保留 close-button 类名']);
      if (component === 'button') assert.deepEqual(closeButtonIssues(['fixture.jsx'], () => source.replace('<button>', '<button className="close-button">')), []);
    }
  });
}

test('shared close guard reports the source line across attributes, nesting and conditional arms', () => {
  for (const source of ['<IconButton aria-label="关闭"><Icon name="close" /></IconButton>', '<IconButton\n disabled={busy}\n aria-label="关闭"><span><Icon size={12} name="close" /></span></IconButton>', '<Button>{shown ? <Icon name="close" /> : <Icon name="plus" />}</Button>', '<Button>{shown ? <Icon name="plus" /> : <Icon name="close" />}</Button>']) {
    const message = closeButtonIssues(['fixture.jsx'], () => `const prior = null;\nconst view = ${source};`).join('\n');
    assert.match(message, /fixture\.jsx:2 请用 CloseButton/);
  }
  assert.throws(() => closeButtonIssues([], read), /扫描读坏：一份 JSX/);
  assert.throws(() => closeButtonIssues(['bad.jsx'], () => '<button'), /扫描读坏：bad\.jsx/);
});

test('desktop and mobile import the same compact circle and neutral keyboard focus recipe', () => {
  assert.match(read('../src/style.css'), /@import '\.\/close-button\.css'/);
  assert.match(read('../mobile/mobile-window.css'), /@import '\.\.\/src\/close-button\.css'/);
  const style = read('../src/close-button.css');
  assert.match(read('../mobile/mobile-controls.css'), /\.mobile-shell button\.close-button\.close-button\s*\{ --close-hit-size: var\(--control-touch-size\);/);
  assert.match(style, /:focus-visible:not\(:where\(:root\[data-mobile-input=pointer\] \*\)\)::before,[^{]*\{ border-color: var\(--ink-accent\);/);
  for (const file of ['../src/composer.css', '../src/login.css', '../mobile/mobile-conversation.css']) assert.doesNotMatch(read(file), /(?:\.remove-attachment|\.login-close)[^{]*\{[^}]*(?:border:|border-radius:|outline:)/);
});
