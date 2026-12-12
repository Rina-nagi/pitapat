import { after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import looseAssert from 'node:assert';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { formatWithOptions } from 'node:util';
import vm from 'node:vm';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { viteFileUrlExternal, requireViteFileUrl } from './vite-file-url.mjs';

GlobalRegistrator.register({
  url: 'http://127.0.0.1/',
  width: 1400,
  height: 900,
  settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true, disableIframePageLoading: true, handleDisabledFileLoadingAsSuccess: true },
});
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const require = createRequire(import.meta.url);
const React = require('react');
const { createRoot } = require('react-dom/client');
const { buildSync } = require('esbuild');

export const { act } = React;
export { require };

const setTimer = globalThis.setTimeout;
export const idle = () => new Promise(resolve => setTimer(resolve, 0));
export const settled = fn => act(async () => { await fn?.(); await idle(); });

export function replaceGlobal(t, key, value) {
  const prior = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  t.after(() => { if (prior) Object.defineProperty(globalThis, key, prior); else delete globalThis[key]; });
}

// happy-dom reports every iframe it was configured not to load through console.error.
const iframeNotLoaded = args => typeof args[0]?.message === 'string' && /Iframe page loading is disabled/.test(args[0].message);
const nodeExperimental = args => typeof args[0] === 'string' && /^\(node:\d+\) ExperimentalWarning: /.test(args[0]);
const ignored = args => iframeNotLoaded(args) || nodeExperimental(args);
export const consoleErrorText = args => formatWithOptions({ depth: 1, breakLength: Infinity }, ...args);
export const countedConsoleErrors = () => console.error.mock.calls.map(call => call.arguments).filter(args => !ignored(args));
export function failOnConsoleErrors() {
  const consoleError = console.error;
  beforeEach(t => { t.mock.method(console, 'error', (...args) => { if (!ignored(args)) consoleError(...args); }); });
  // node runs t.after hooks in registration order, so this check runs after the test's own teardown.
  afterEach(t => { t.after(() => {
    const counted = countedConsoleErrors();
    assert.equal(counted.length, 0, counted.length ? `no React warning or error, first: ${consoleErrorText(counted[0]).slice(0, 300)}` : undefined);
  }); });
}

// happy-dom 21 has no Popover API.
if (!HTMLElement.prototype.showPopover) {
  const open = new WeakSet(), matches = Element.prototype.matches;
  const toggle = (node, next) => {
    if (open.has(node) === next) return;
    if (next) open.add(node); else open.delete(node);
    node.dispatchEvent(Object.assign(new Event('toggle'), { oldState: next ? 'closed' : 'open', newState: next ? 'open' : 'closed' }));
  };
  Object.assign(HTMLElement.prototype, {
    showPopover() { toggle(this, true); },
    hidePopover() { toggle(this, false); },
    togglePopover(force) { toggle(this, force ?? !open.has(this)); return open.has(this); },
  });
  Element.prototype.matches = function (selector) { return selector === ':popover-open' ? open.has(this) : matches.call(this, selector); };
}

// happy-dom 21 has no :modal, and a removed dialog keeps reporting open.
if (!(() => {
  const probe = document.createElement('dialog');
  document.body.append(probe);
  probe.showModal();
  try { return probe.matches(':modal'); } catch { return false; } finally { probe.close(); probe.remove(); }
})()) {
  const modal = new WeakSet(), { show, showModal, close } = HTMLDialogElement.prototype, { matches, closest } = Element.prototype;
  const isModal = node => modal.has(node) && node.open && node.isConnected;
  const modalSelector = selector => selector === ':modal' || selector === 'dialog:modal';
  Object.assign(HTMLDialogElement.prototype, {
    show() { modal.delete(this); return show.call(this); },
    showModal() { showModal.call(this); modal.add(this); },
    close(...args) { modal.delete(this); return close.apply(this, args); },
  });
  Element.prototype.matches = function (selector) { return modalSelector(selector) ? isModal(this) : matches.call(this, selector); };
  Element.prototype.closest = function (selector) {
    if (!modalSelector(selector)) return closest.call(this, selector);
    for (let node = this; node; node = node.parentElement) if (isModal(node)) return node;
    return null;
  };
}

// happy-dom 21 lacks Element.moveBefore; insertBefore keeps the order but not focus or iframe state.
if (!Element.prototype.moveBefore) Element.prototype.moveBefore = function (node, child) { return this.insertBefore(node, child); };

class DomNode {
  constructor(id, node) {
    this.id = id;
    this.html = (node.outerHTML ?? `${node.nodeName} ${JSON.stringify(node.textContent ?? '')}`).slice(0, 200);
  }
}
const plain = value => Array.isArray(value) || (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype);
const fields = value => Reflect.ownKeys(value).flatMap(key => {
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field.enumerable && 'value' in field ? [[key, field.value]] : [];
});
const holdsNode = (value, depth = 0) => value instanceof Node || (depth < 4 && plain(value) && fields(value).some(([, item]) => holdsNode(item, depth + 1)));
function standIns() {
  const seen = new Map();
  let nodes = 0;
  const swap = (value, depth = 0) => {
    if (seen.has(value)) return seen.get(value);
    if (value instanceof Node) {
      seen.set(value, Object.freeze(new DomNode(++nodes, value)));
      return seen.get(value);
    }
    if (depth >= 4 || !plain(value)) return value;
    const copy = Array.isArray(value) ? [] : {};
    seen.set(value, copy);
    for (const key of Reflect.ownKeys(value)) {
      const field = Object.getOwnPropertyDescriptor(value, key);
      if ('value' in field) field.value = swap(field.value, depth + 1);
      Object.defineProperty(copy, key, field);
    }
    return copy;
  };
  return swap;
}
const operators = { equal: '==', notEqual: '!=', strictEqual: 'strictEqual', notStrictEqual: 'notStrictEqual', deepEqual: 'deepEqual', notDeepEqual: 'notDeepEqual', deepStrictEqual: 'deepStrictEqual', notDeepStrictEqual: 'notDeepStrictEqual', partialDeepStrictEqual: 'partialDeepStrictEqual' };
const failed = new Error('comparison failed');
for (const target of [looseAssert, assert]) {
  for (const name of Object.keys(operators)) {
    const original = target[name];
    if (!original) continue;
    const operator = operators[original.name];
    target[name] = function compare(...args) {
      if (args.length < 2) return original.apply(this, args);
      try {
        return original.call(this, args[0], args[1], failed);
      } catch (error) {
        if (error !== failed) throw error;
      }
      const [actual, expected, message] = args;
      if (message instanceof Error) throw message;
      const swap = holdsNode(actual) || holdsNode(expected) ? standIns() : value => value;
      throw new assert.AssertionError({ actual: swap(actual), expected: swap(expected), message, operator, stackStartFn: compare });
    };
  }
}

globalThis.fetch = async url => { throw new Error(`unexpected fetch in test: ${url}`); };

const codes = new Map(), sourceDir = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = options => buildSync({ ...options, bundle: true, platform: 'browser', format: 'cjs', write: false, external: [viteFileUrlExternal, 'react', 'react-dom'], loader: { '.css': 'empty', '.md': 'text' } }).outputFiles[0].text;
export function compile(file) {
  const entry = fileURLToPath(new URL(`../src/${file}`, import.meta.url));
  if (!codes.has(entry)) codes.set(entry, bundle({ entryPoints: [entry] }));
  return { entry, code: codes.get(entry) };
}

export function evaluateTogether(...files) {
  const contents = files.map((file, index) => `export * as m${index} from ${JSON.stringify(`./${file}`)};`).join('\n');
  const entry = `${sourceDir}[${files.join(' + ')}]`;
  if (!codes.has(entry)) codes.set(entry, bundle({ stdin: { contents, resolveDir: sourceDir, sourcefile: entry, loader: 'js' } }));
  const exports = evaluate({ entry, code: codes.get(entry) });
  return files.map((file, index) => exports[`m${index}`]);
}

export function evaluate({ entry, code }, resolve = require) {
  const module = { exports: {} };
  vm.runInThisContext(`(function (module, exports, require) {${code}\n})`, { filename: entry })(module, module.exports, requireViteFileUrl(resolve));
  return module.exports;
}

const modules = new Map();
export function load(file, name = 'default') {
  if (!modules.has(file)) modules.set(file, evaluate(compile(file)));
  const exports = modules.get(file);
  return name === '*' ? exports : exports[name];
}

const roots = new Set();
export async function mount(element) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const view = {
    container,
    async rerender(next) { await act(async () => root.render(next)); },
    async unmount() {
      if (!roots.delete(view)) return;
      await act(async () => root.unmount());
      container.remove();
    },
  };
  roots.add(view);
  await act(async () => root.render(element));
  return view;
}

export async function mountHook(useHook, props, { wrap = element => element } = {}) {
  const hook = { current: undefined, renders: 0 };
  function HookProbe({ props }) {
    hook.current = useHook(props);
    hook.renders++;
    return null;
  }
  const element = next => wrap(React.createElement(HookProbe, { props: next }));
  const view = await mount(element(props));
  return Object.assign(hook, {
    rerender: next => view.rerender(element(props = { ...props, ...next })),
    unmount: view.unmount,
  });
}

export async function listenerLedger(t, target = document) {
  // React gives a document one selectionchange listener with the first root mounted in it and never removes it.
  await (await mount(React.createElement('span'))).unmount();
  const live = [];
  const find = (type, listener, options) => {
    const capture = typeof options === 'object' ? Boolean(options?.capture) : Boolean(options);
    return [live.findIndex(entry => entry.type === type && entry.listener === listener && entry.capture === capture), { type, listener, capture }];
  };
  const { addEventListener: add, removeEventListener: remove } = target;
  t.mock.method(target, 'addEventListener', function (...args) {
    const [at, entry] = find(...args);
    if (at < 0) live.push(entry);
    return add.apply(this, args);
  });
  t.mock.method(target, 'removeEventListener', function (...args) {
    const [at] = find(...args);
    if (at >= 0) live.splice(at, 1);
    return remove.apply(this, args);
  });
  return () => live.map(({ type, capture }) => `${type}:${capture}`).sort();
}

export async function settle(turns = 20) {
  await act(async () => { for (let i = 0; i < turns; i++) await Promise.resolve(); });
}

export const text = node => node?.textContent ?? '';
export const all = (root, selector) => [...root.querySelectorAll(selector)];
export const button = (root, label) => all(root, 'button').find(node => node.textContent.trim() === label || node.getAttribute('aria-label') === label);

export async function click(node) {
  await act(async () => { node.click(); });
}

export async function type(node, value) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set;
  await act(async () => {
    setter.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

export async function submit(form) {
  await act(async () => { form.requestSubmit(); });
}

export async function dispatch(node, event) {
  await act(async () => { node.dispatchEvent(event); });
  return event;
}

after(async () => {
  for (const view of [...roots]) await view.unmount();
  await GlobalRegistrator.unregister();
});
