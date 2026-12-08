import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { parseHTML } from 'linkedom';
import { transformSync } from 'esbuild';

const readMobile = name => readFileSync(new URL(`../mobile/${name}`, import.meta.url), 'utf8');
const splash = new vm.Script(readMobile('splash.js'));
const loader = new vm.Script(readMobile('loadApp.js')
  .replace("import '../src/theme.css';", '')
  .replace("import('./main.jsx')", 'importMain()'));
const flush = () => new Promise(setImmediate);
const main = new vm.Script(transformSync(readMobile('main.jsx'), { loader: 'jsx', format: 'cjs' }).code);

function element(tagName) {
  const classes = new Set();
  return Object.assign(new EventTarget(), {
    tagName, children: [], inert: false, isConnected: false, naturalWidth: 1,
    attributes: new Map(), classList: { add: name => classes.add(name), contains: name => classes.has(name) }, style: { setProperty() {} },
    setAttribute(name, value) { this.attributes.set(name, value); },
    append(...nodes) {
      nodes.forEach(node => { node.isConnected = true; });
      this.children.push(...nodes);
    },
    remove() { this.isConnected = false; },
  });
}

function clock(browser) {
  const timers = new Map();
  let now = 0, serial = 0;
  browser.setTimeout = (fn, ms) => { timers.set(++serial, { fn, at: now + ms }); return serial; };
  browser.clearTimeout = id => timers.delete(id);
  return function advance(ms) {
    const end = now + ms;
    for (;;) {
      const next = [...timers].sort(([, a], [, b]) => a.at - b.at)[0];
      if (!next || next[1].at > end) break;
      const [id, { fn, at }] = next;
      now = at;
      timers.delete(id);
      fn();
    }
    now = end;
  };
}

function fixture({ standalone = true, displayMode = false, reduce = false, seen = new Map(), decode, forbiddenStorage, onImport } = {}) {
  const browser = new EventTarget();
  const appRoot = element('div');
  const body = element('body'), head = element('head');
  const { document } = parseHTML(readMobile('index.html'));
  appRoot.dataset = document.getElementById('root').dataset;
  browser.document = Object.assign(new EventTarget(), {
    body, head, getElementById: () => appRoot, createElement: tag => Object.assign(element(tag), { decode }),
  });
  browser.getComputedStyle = node => ({ opacity: node.opacity ?? 0 });
  browser.navigator = { standalone };
  browser.matchMedia = query => ({ matches: query === '(display-mode: standalone)' ? displayMode : reduce });
  Object.defineProperty(browser, 'sessionStorage', { get() {
    if (forbiddenStorage) throw Error('unavailable');
    return { getItem: key => seen.get(key) ?? null, setItem: (key, value) => seen.set(key, value) };
  } });
  const advance = clock(browser), frames = new Map();
  let frameId = 0, imports = 0;
  browser.requestAnimationFrame = fn => { frames.set(++frameId, fn); return frameId; };
  browser.cancelAnimationFrame = id => frames.delete(id);
  function loadScript(script) {
    browser.document.currentScript = script;
    splash.runInNewContext({ window: browser });
    browser.document.currentScript = null;
  }
  return {
    browser, appRoot, seen, advance, head, loadScript,
    boot() { return loader.runInNewContext({ window: browser, AbortController, importMain: () => { imports++; onImport?.(); } }); },
    imports: () => imports,
    start() {
      const script = element('script');
      loadScript(script);
      script.startMobileSplash(() => {});
      return body.children[0];
    },
    overlays: () => body.children.filter(node => node.isConnected),
    async frame() {
      await flush();
      for (const id of [...frames.keys()]) {
        const fn = frames.get(id);
        frames.delete(id);
        fn?.();
      }
      await flush();
    },
  };
}

function mountApp({ browser }) {
  let commit;
  const modules = {
    react: { createElement: (type, props) => ({ type, props }), useLayoutEffect: effect => { commit = effect; } },
    'react-dom/client': { createRoot: () => ({ render: ({ type, props }) => type(props) }) },
    './MobileApp.jsx': () => null,
    './webDeviceSource.js': { createWebDeviceSource: () => ({ start() {} }) },
  };
  main.runInNewContext({ window: browser, document: browser.document, Event, require: name => modules[name] });
  return () => commit();
}

const has = (node, name) => node.classList.contains(name);
const click = node => node.dispatchEvent(new Event('click'));

async function loadSplashAssets(f, { script = true, style = true } = {}) {
  const [scriptNode, styleNode] = f.head.children;
  if (script) { f.loadScript(scriptNode); scriptNode.dispatchEvent(new Event('load')); }
  if (style) styleNode.dispatchEvent(new Event('load'));
  await flush();
  return f.overlays()[0];
}

test('the page boots without fetching splash assets in tabs, on reload, and without storage', async () => {
  const first = fixture();
  first.boot();
  for (const options of [{ standalone: false }, { seen: first.seen }, { forbiddenStorage: true }]) {
    const f = fixture(options);
    await f.boot();
    assert.equal(f.head.children.length, 0);
    assert.equal(f.imports(), 1);
  }
});

test('both installation signals wait until a visible first paw has crossed a paint frame before loading App', async () => {
  for (const mode of [{}, { standalone: false, displayMode: true }]) {
    const f = fixture(mode);
    f.boot();
    const overlay = await loadSplashAssets(f);
    assert.ok(overlay.isConnected && f.appRoot.inert);
    assert.equal(overlay.children[0].children.length, 6);
    await f.frame();
    await f.frame();
    assert.ok(has(overlay, 'is-playing'));
    assert.equal(f.imports(), 0);
    overlay.children[0].children[0].opacity = .6;
    await f.frame();
    assert.equal(f.imports(), 0);
    await f.frame();
    assert.equal(f.imports(), 1);
    f.advance(5000);
    f.browser.document.dispatchEvent(new Event('visibilitychange'));
    f.browser.dispatchEvent(new Event('pageshow'));
    assert.equal(f.overlays().length, 0);
  }
});

test('pending splash script or stylesheet cannot hold App, and late assets never play', async () => {
  for (const pending of [{ script: false }, { style: false }]) {
    const f = fixture();
    f.boot();
    assert.equal(await loadSplashAssets(f, pending), undefined);
    assert.equal(f.imports(), 0);
    f.advance(1200);
    await flush();
    assert.equal(f.imports(), 1);
    assert.ok(f.head.children.every(node => !node.isConnected));
    assert.equal(await loadSplashAssets(f), undefined);
    assert.equal(f.appRoot.inert, false);
    assert.equal(f.imports(), 1);
  }
});

test('assets loaded just before the deadline still play through when the first paw paints after it', async () => {
  const f = fixture();
  f.boot();
  await loadSplashAssets(f, { style: false });
  f.advance(1199);
  const overlay = await loadSplashAssets(f, { script: false });
  await f.frame();
  f.advance(121);
  await flush();
  assert.ok(overlay.isConnected && has(overlay, 'is-playing'));
  assert.equal(f.imports(), 0);
  overlay.children[0].children[0].opacity = .6;
  await f.frame();
  assert.equal(f.imports(), 0);
  await f.frame();
  assert.equal(f.imports(), 1);
  mountApp(f)();
  f.advance(1858);
  assert.equal(has(overlay, 'is-leaving'), false);
  f.advance(1);
  assert.ok(has(overlay, 'is-done') && has(overlay, 'is-leaving'));
  f.advance(380);
  assert.equal(overlay.isConnected, false);
  assert.equal(f.imports(), 1);
});

test('if no paw paints, the main request starts by the hard removal deadline without another frame', async () => {
  const f = fixture({ decode: () => new Promise(() => {}), onImport: () => assert.ok(overlay.isConnected) });
  f.boot();
  const overlay = await loadSplashAssets(f);
  assert.ok(f.appRoot.inert);
  f.advance(1200);
  await flush();
  assert.ok(overlay.isConnected);
  assert.equal(f.imports(), 0);
  f.advance(3800);
  assert.equal(f.imports(), 1);
  assert.equal(f.appRoot.inert, false);
  assert.equal(f.overlays().length, 0);
  await f.frame();
  assert.equal(f.imports(), 1);
});

test('the first React commit does not interrupt the animation, and completion waits on the first commit', async () => {
  for (const commitEarly of [true, false]) {
    const f = fixture(), overlay = f.start(), commit = mountApp(f);
    await f.frame();
    assert.ok(has(overlay, 'is-playing'));
    if (commitEarly) commit();
    f.advance(1979);
    assert.equal(has(overlay, 'is-leaving'), false);
    f.advance(1);
    assert.ok(has(overlay, 'is-done'));
    assert.equal(has(overlay, 'is-leaving'), commitEarly);
    if (!commitEarly) commit();
    assert.ok(has(overlay, 'is-leaving'));
    assert.equal(f.appRoot.inert, false);
    f.advance(380);
    assert.equal(overlay.isConnected, false);
  }
});

test('skip jumps straight to the last frame before or after the App is ready', async () => {
  for (const commitEarly of [true, false]) {
    const f = fixture(), overlay = f.start(), commit = mountApp(f);
    if (commitEarly) commit();
    click(overlay);
    assert.ok(has(overlay, 'is-done'));
    assert.equal(has(overlay, 'is-leaving'), commitEarly);
    await f.frame();
    assert.equal(has(overlay, 'is-playing'), false);
    if (!commitEarly) commit();
    assert.ok(has(overlay, 'is-leaving'));
    f.advance(380);
    assert.equal(overlay.isConnected, false);
  }
});

test('five seconds is a hard deadline even if decoding or the main bundle never finishes', async () => {
  for (const decode of [undefined, () => new Promise(() => {})]) {
    const f = fixture({ decode }), overlay = f.start();
    await f.frame();
    f.advance(4500);
    assert.equal(has(overlay, 'is-leaving'), false);
    f.advance(100);
    assert.ok(has(overlay, 'is-leaving'));
    f.advance(400);
    assert.equal(overlay.isConnected, false);
    assert.equal(f.appRoot.inert, false);
  }
});

test('reduced motion hands off after the original 600ms hold', async () => {
  const f = fixture({ reduce: true }), overlay = f.start();
  mountApp(f)();
  await f.frame();
  f.advance(599);
  assert.equal(has(overlay, 'is-leaving'), false);
  f.advance(1);
  assert.ok(has(overlay, 'is-leaving'));
});

test('the production entry signals safely when splash code was missing or did not play', () => {
  const seen = new Map();
  fixture({ seen }).boot();
  for (const f of [fixture(), fixture({ standalone: false }), fixture({ seen })]) {
    assert.doesNotThrow(() => mountApp(f)());
    assert.equal(f.appRoot.inert, false);
  }
});

function inlinePolicyViolations(html) {
  const { document } = parseHTML(html);
  return [...document.querySelectorAll('*')].filter(el => {
    const tagName = el.localName.toLowerCase();
    return tagName === 'style' || (tagName === 'script' && (!el.getAttribute('src') || el.textContent.trim()))
      || [...el.attributes].some(({ name }) => /^style$|^on/i.test(name));
  });
}

test('entry HTML allows external assets but no inline script, style, or event handler', () => {
  for (const blocked of [
    '<script>boot()</script>', '<script src="external.js">boot()</script>', '<STYLE>body{}</STYLE>',
    '<div data-safe="1" STYLE = "color:red"></div>', '<div onclick="boot()"></div>',
  ]) assert.equal(inlinePolicyViolations(blocked).length, 1);
  assert.equal(inlinePolicyViolations('<!-- <style></style> --><div data-style="none"></div><script src="external.js"></script>').length, 0);
  assert.equal(inlinePolicyViolations(readMobile('index.html')).length, 0);
});
