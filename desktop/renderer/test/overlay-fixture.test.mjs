import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { controlNodes } from './control-fixture.mjs';
import { overlayFixture } from './overlay-fixture.mjs';
import { bindOverlayRefs, overlayDocument } from './overlay-dom-fixture.mjs';

const require = createRequire(import.meta.url), { buildSync } = require('esbuild');
const source = readFileSync(new URL('../src/Dialog.jsx', import.meta.url), 'utf8');
function load(contents) {
  const effects = [], fixture = overlayFixture(React, effect => effects.push(effect));
  const code = buildSync({ stdin: { contents, resolveDir: fileURLToPath(new URL('../src/', import.meta.url)), sourcefile: 'Dialog.jsx', loader: 'jsx' }, bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react'], loader: { '.css': 'empty' } }).outputFiles[0].text;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, require: name => name === 'react' ? fixture.react : require(name), ...fixture.environment });
  return { fixture, Dialog: module.exports.default, flush() { while (effects.length) effects.shift()(); } };
}

for (const hook of ['useEffect', 'useLayoutEffect']) test(`actual Dialog children retain independent refs/${hook} across rerenders without inventing key warnings`, t => {
  const messages = []; t.mock.method(console, 'error', (...args) => messages.push(args));
  const contents = hook === 'useEffect' ? source : source.replaceAll('useEffect', 'useLayoutEffect');
  if (hook === 'useLayoutEffect') assert.notEqual(contents, source);
  const { fixture, Dialog, flush } = load(contents);
  const closed = [], props = name => ({ key: name, title: name, 'aria-label': name, onCloseRequest: () => closed.push(name) });
  const view = () => React.createElement('div', null, [React.createElement(Dialog, props('first')), React.createElement(Dialog, props('second'))]);
  const first = fixture.render(view()); flush();
  const native = controlNodes(first).filter(node => node.type === 'dialog');
  assert.equal(native.length, 2); assert.notEqual(native[0].props.ref, native[1].props.ref);
  assert.equal(native[0].props.ref.current.open, true); assert.equal(native[1].props.ref.current.open, true);
  const next = controlNodes(fixture.render(view())).filter(node => node.type === 'dialog'); flush();
  assert.equal(next[0].props.ref, native[0].props.ref); assert.equal(next[1].props.ref, native[1].props.ref);
  for (const node of next) node.props.onCancel({ preventDefault() {} });
  assert.deepEqual(closed, ['first', 'second']);
  assert.match(renderToStaticMarkup(first), /first/); assert.deepEqual(messages, []);
  fixture.close();
  assert.equal(native[0].props.ref.current.open, false); assert.equal(native[1].props.ref.current.open, false);
});

test('explicit close-button ref targets the existing close control and restores the opener', () => {
  const { fixture, Dialog, flush } = load(source), close = { current: null }, field = { current: null };
  const opener = fixture.environment.document.activeElement;
  const tree = fixture.render(React.createElement(Dialog, { title: 'Close focus', closeLabel: 'Close focus', closeButtonRef: close, initialFocusRef: close, onCloseRequest() {} }, React.createElement('input', { ref: field })));
  flush();
  const buttons = controlNodes(tree).filter(node => node.type === 'button');
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].props.ref, close);
  assert.equal(fixture.environment.document.activeElement, close.current);
  assert.notEqual(close.current, field.current);
  fixture.close();
  assert.equal(fixture.environment.document.activeElement, opener);
});

test('native fixture queries follow current disabled children without resetting modal state or replacing supplied nodes', () => {
  const document = overlayDocument(), ref = { current: null };
  const view = disabled => React.createElement('dialog', { ref }, React.createElement('button', { disabled }, 'action'));
  bindOverlayRefs(view(false), document);
  const node = ref.current; node.showModal();
  assert.equal(node.querySelectorAll('button:not(:disabled)').length, 1);
  bindOverlayRefs(view(true), document);
  assert.equal(ref.current, node); assert.equal(node.open, true);
  assert.equal(node.querySelectorAll('button:not(:disabled)').length, 0);
  const supplied = { querySelectorAll: () => ['provided'] }, custom = { current: supplied };
  bindOverlayRefs(React.createElement('dialog', { ref: custom }), document);
  assert.equal(custom.current, supplied); assert.deepEqual(supplied.querySelectorAll(), ['provided']);
});

test('the overlay loader fails loudly when the actual component gains a hook it cannot emulate', () => {
  const changed = source.replace('  const dialog = useRef(null);', '  React.useMemo(() => null, []);\n  const dialog = useRef(null);');
  assert.notEqual(changed, source);
  const { fixture, Dialog } = load(changed);
  assert.throws(() => fixture.render(React.createElement(Dialog, { title: 'unsupported', onCloseRequest() {} })), /Cannot expand overlay Dialog: unsupported hook useMemo/);
});
