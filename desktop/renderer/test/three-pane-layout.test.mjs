import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
const require = createRequire(import.meta.url), { build } = require('esbuild');
const source = file => fileURLToPath(new URL(`../src/${file}`, import.meta.url));

async function bundle(entry) {
  const code = (await build({ entryPoints: [source(entry)], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.css': 'empty' }, logLevel: 'silent', plugins: [{ name: 'stub-browser', setup(builder) {
    builder.onResolve({ filter: /BrowserPanel\.jsx$/ }, () => ({ path: 'browser-stub', namespace: 'test' }));
    builder.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export default function BrowserPanel(){return null}', loader: 'jsx' }));
  } }] })).outputFiles[0].text;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', code)(require, module, module.exports);
  return module.exports;
}

const layout = await bundle('threePaneLayout.js'), panel = await bundle('sidePanelLayout.js');

const folded = (windowWidth, right, browserWidth) => windowWidth < layout.collapseBelow({ right, browserWidth });

test('the left column folds only when the centre would drop under 560, and the browser and the order panel share one rule', () => {
  assert.equal(folded(268 + 480 + 20 + 560, 'browser', 480), false);
  assert.equal(folded(268 + 480 + 20 + 559, 'browser', 480), true);
  assert.equal(folded(268 + 360 + 560, 'inspector', 480), false);
  assert.equal(folded(268 + 360 + 559, 'inspector', 480), true);
  assert.equal(folded(960, 'none', 480), false);
  assert.equal(layout.navState({ manual: true, tight: false }), 'manual');
  assert.equal(layout.navState({ manual: false, tight: true }), 'auto');
});

test('dragging the window 1400 → 960 → 1400 flips the left column once each way, never back and forth', () => {
  const widths = [...Array.from({ length: 441 }, (_, i) => 1400 - i), ...Array.from({ length: 441 }, (_, i) => 960 + i)];
  for (const [right, width] of [['browser', 360], ['browser', 480], ['inspector', 480]]) {
    const states = widths.map(windowWidth => folded(windowWidth, right, width));
    const switches = states.filter((state, i) => i && state !== states[i - 1]).length;
    assert.equal(switches, 2, `${right} ${width}: ${switches} switches`);
    assert.equal(states[0], false); assert.equal(states[440], true); assert.equal(states.at(-1), false);
  }
});

test('the browser keeps its own pixel width: 360 at the narrowest and never past a 560 centre, measured against the whole three-pane row the left column folds out of', () => {
  assert.equal(panel.clampBrowserWidth(100, 1280), 360);
  assert.equal(panel.clampBrowserWidth(5000, 1280), 1280 - 20 - 560);
  assert.equal(panel.clampBrowserWidth(480, 1280), 480, 'a width that only fits once the left column folds is kept, so the column folds instead');
  assert.equal(panel.clampBrowserWidth(Infinity, 1280), 1280 - 20 - 560);
  assert.equal(panel.clampBrowserWidth('not a number', 1280), 480);
});

async function mountHook({ width, panelOpen = false, inspectorOpen = false }) {
  const { window } = parseHTML('<html><body><div id="root"></div><button id="outside"></button></body></html>');
  const values = { window, document: window.document, navigator: window.navigator, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, Event: window.Event, localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, IS_REACT_ACT_ENVIRONMENT: true };
  const prior = Object.fromEntries(Object.keys(values).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(values)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  window.innerWidth = width;
  const queries = new Set();
  window.matchMedia = query => {
    const less = query.match(/width < (\d+)px/), most = query.match(/max-width: (\d+)px/);
    const evaluate = () => less ? window.innerWidth < Number(less[1]) : window.innerWidth <= Number(most[1]);
    const media = { listeners: new Set(), last: evaluate(), get matches() { return evaluate(); },
      addEventListener: (_, listener) => media.listeners.add(listener), removeEventListener: (_, listener) => media.listeners.delete(listener) };
    queries.add(media);
    return media;
  };
  const resize = next => act(async () => {
    window.innerWidth = next;
    for (const media of queries) if (media.matches !== media.last) { media.last = media.matches; media.listeners.forEach(listener => listener()); }
  });
  const { default: useThreePane, usePickedView } = await bundle('useThreePane.js');
  let pane, pick;
  function Probe(props) {
    const [, setView, picks] = usePickedView('conversation');
    pick = setView;
    pane = useThreePane({ ...props, picks });
    return React.createElement('div', null, React.createElement('aside', { ref: pane.surface, id: 'nav' }, React.createElement('button', { id: 'session' })), React.createElement('button', { ref: pane.trigger, id: 'toggle', onClick: pane.toggle }));
  }
  const root = createRoot(window.document.getElementById('root'));
  let props = { panelOpen, inspectorOpen };
  const render = async next => { props = { ...props, ...next }; await act(async () => root.render(React.createElement(Probe, props))); };
  await render({});
  const fire = async (type, target, init = {}) => act(async () => {
    const event = new window.Event(type, { bubbles: true });
    Object.assign(event, init);
    target.dispatchEvent(event);
  });
  const close = async () => {
    await act(async () => root.unmount());
    for (const key of Object.keys(values)) prior[key] ? Object.defineProperty(globalThis, key, prior[key]) : delete globalThis[key];
  };
  return { window, resize, pane: () => pane, pick: view => act(async () => pick(view)), render, fire, toggle: () => act(async () => pane.toggle()), close, get: id => window.document.getElementById(id) };
}

test('an auto-folded left column floats over the centre without closing the browser, and Esc, an outside click or any pick, even of the page already open, put it back', async () => {
  const h = await mountHook({ width: 1280, panelOpen: true });
  try {
    assert.equal(h.pane().collapsed, true); assert.equal(h.pane().floating, false);
    await h.toggle();
    assert.equal(h.pane().floating, true, 'the toggle floats the folded column');
    await h.fire('keydown', h.window.document, { key: 'Escape' });
    assert.equal(h.pane().floating, false, 'Esc');
    await h.toggle();
    await h.fire('pointerdown', h.get('session'));
    assert.equal(h.pane().floating, true, 'a click inside the floating column keeps it');
    await h.fire('pointerdown', h.get('outside'));
    assert.equal(h.pane().floating, false, 'outside click');
    await h.toggle();
    await h.pick('group');
    assert.equal(h.pane().floating, false, 'picking another page');
    await h.toggle();
    await h.pick('group');
    assert.equal(h.pane().floating, false, 'picking the page already open');
    assert.equal(h.pane().collapsed, true, 'the browser stayed open the whole time');
  } finally { await h.close(); }
});

test('a column the user folded by hand stays folded when the right side opens and closes, and unfolding it on a tight window floats it', async () => {
  const h = await mountHook({ width: 1280 });
  try {
    assert.equal(h.pane().collapsed, false);
    await h.toggle();
    assert.equal(h.pane().collapsed, true, 'folded by hand');
    await h.render({ panelOpen: true });
    await h.render({ panelOpen: false });
    assert.equal(h.pane().collapsed, true, 'closing the right side does not unfold a hand-folded column');
    await h.render({ panelOpen: true });
    await h.toggle();
    assert.equal(h.pane().floating, true, 'there is no room to dock it, so it floats');
    await h.render({ panelOpen: false });
    assert.equal(h.pane().collapsed, false, 'once the right side closes the column docks again');
    assert.equal(h.pane().floating, false);
  } finally { await h.close(); }
});

test('the window growing past the line docks an auto-folded column without a click, and shrinking folds it again', async () => {
  const h = await mountHook({ width: 1187, inspectorOpen: true });
  try {
    assert.equal(h.pane().collapsed, true);
    await h.resize(1188);
    assert.equal(h.pane().collapsed, false);
    await h.resize(1187);
    assert.equal(h.pane().collapsed, true);
    await h.toggle();
    assert.equal(h.pane().floating, true);
    await h.resize(1188);
    await h.resize(1187);
    assert.equal(h.pane().floating, false, 'a column that docked on the way does not float back by itself');
  } finally { await h.close(); }
});
