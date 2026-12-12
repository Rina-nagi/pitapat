const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const BrowserController = require('../desktop/main/BrowserController');

const ROOT = path.join(__dirname, '..');

function browserFixture() {
  const calls = [];
  const states = [];
  let viewOptions;
  let created = 0;

  class Debugger extends EventEmitter {
    constructor() {
      super();
      this.attached = false;
    }

    isAttached() { return this.attached; }

    attach(version) {
      this.attached = true;
      calls.push(['attach', version]);
    }

    detach() { this.attached = false; }

    async sendCommand(method, params = {}) {
      calls.push([method, params]);
      if (method === 'Page.navigate') {
        contents.url = params.url;
        queueMicrotask(() => contents.emit('did-finish-load'));
        return { frameId: 'frame-1' };
      }
      if (method === 'Page.getNavigationHistory') {
        return { currentIndex: 1, entries: [{ id: 41 }, { id: 42 }] };
      }
      if (method === 'Page.navigateToHistoryEntry') {
        contents.url = 'https://previous.example/';
        queueMicrotask(() => contents.emit('did-finish-load'));
        return {};
      }
      if (method === 'Accessibility.getFullAXTree') {
        return {
          nodes: [
            { nodeId: 'root', role: { value: 'RootWebArea' }, name: { value: 'Secret page' }, childIds: ['button', 'input'] },
            { nodeId: 'button', parentId: 'root', backendDOMNodeId: 11, role: { value: 'button' }, name: { value: 'Reveal' } },
            { nodeId: 'input', parentId: 'root', backendDOMNodeId: 12, role: { value: 'textbox' }, name: { value: 'Code' }, value: { value: 'old' } },
          ],
        };
      }
      if (method === 'DOM.getBoxModel') {
        return { model: { content: [10, 20, 30, 20, 30, 40, 10, 40] } };
      }
      if (method === 'Page.captureScreenshot') return { data: 'cG5n' };
      return {};
    }
  }

  const contents = new EventEmitter();
  contents.debugger = new Debugger();
  contents.url = '';
  contents.title = '';
  contents.destroyed = false;
  contents.getURL = () => contents.url;
  contents.getTitle = () => contents.title;
  contents.isDestroyed = () => contents.destroyed;
  contents.close = () => { contents.destroyed = true; };
  contents.navigationHistory = { canGoBack: () => contents.url !== '' };
  contents.loading = false;
  contents.isLoading = () => contents.loading;
  contents.reload = () => { calls.push(['reload']); contents.reloadNow?.(); };
  contents.stop = () => { calls.push(['stop']); contents.stopNow?.(); };
  contents.setWindowOpenHandler = (handler) => { contents.windowOpenHandler = handler; };

  const view = {
    webContents: contents,
    bounds: null,
    visible: null,
    setBounds(bounds) { this.bounds = { ...bounds }; },
    setVisible(visible) { this.visible = visible; },
  };
  const controller = new BrowserController({
    createView(options) { created += 1; viewOptions = options; return view; },
    onState(state) { states.push(state); },
  });
  return { calls, contents, controller, states, view, viewOptions: () => viewOptions, created: () => created };
}

test('browser controller owns one isolated view and its renderer-facing state', () => {
  const fixture = browserFixture();
  const children = [];
  const window = {
    contentView: {
      addChildView(view) { children.push(view); },
      removeChildView(view) { children.splice(children.indexOf(view), 1); },
    },
    isDestroyed: () => false,
  };

  fixture.controller.attachWindow(window);
  assert.equal(children[0], fixture.view);
  assert.deepEqual(fixture.viewOptions(), {
    webPreferences: {
      partition: 'persist:mousecrew-browser', sandbox: true,
      contextIsolation: true, nodeIntegration: false,
    },
  });
  assert.deepEqual(fixture.contents.windowOpenHandler(), { action: 'deny' });
  assert.deepEqual(fixture.controller.setBounds({ x: 20, y: 30, width: 640, height: 480 }), {
    visible: false,
    bounds: { x: 20, y: 30, width: 640, height: 480 },
    url: '', title: '', canGoBack: false, loading: false,
  });
  assert.equal(fixture.controller.show().visible, true);
  assert.equal(fixture.view.visible, true);
  assert.equal(fixture.controller.hide().visible, false);
  assert.equal(fixture.states.length, 4);

  fixture.controller.detachWindow();
  assert.deepEqual(children, []);
  fixture.controller.destroy();
  assert.equal(fixture.contents.destroyed, true);
});

test('browser controller maps navigation, snapshot refs, input, and screenshots to CDP', async () => {
  const { calls, controller } = browserFixture();

  const state = await controller.navigate('https://example.test/path');
  assert.equal(state.url, 'https://example.test/path');
  const snapshot = await controller.snapshot();
  assert.match(snapshot.text, /button "Reveal" \[ref=e1\]/);
  assert.match(snapshot.text, /textbox "Code" \[ref=e2\] value="old"/);

  await controller.click('e1');
  await controller.fill('e2', 'new value');
  await controller.type('e2', ' plus');
  await controller.press('Enter');
  assert.deepEqual(await controller.screenshot(), { mimeType: 'image/png', data: 'cG5n' });
  assert.equal((await controller.back()).url, 'https://previous.example/');

  assert.deepEqual(calls.slice(0, 2), [
    ['attach', '1.3'], ['Page.navigate', { url: 'https://example.test/path' }],
  ]);
  assert.deepEqual(calls.find(([method]) => method === 'DOM.getBoxModel'), [
    'DOM.getBoxModel', { backendNodeId: 11 },
  ]);
  assert.equal(calls.filter(([method]) => method === 'Input.dispatchMouseEvent').length, 3);
  assert.deepEqual(calls.find(([method]) => method === 'DOM.focus'), [
    'DOM.focus', { backendNodeId: 12 },
  ]);
  assert.equal(calls.some(([method, params]) => (
    method === 'Input.insertText' && params.text === 'new value'
  )), true);
  assert.equal(calls.some(([method]) => method === 'Page.captureScreenshot'), true);
  assert.equal(calls.some(([method, params]) => (
    method === 'Page.navigateToHistoryEntry' && params.entryId === 41
  )), true);
});

test('a navigation replaced or stopped before it loads is not a failure; a real load error still is', async () => {
  const { contents, controller } = browserFixture();
  const sendCommand = contents.debugger.sendCommand.bind(contents.debugger);
  let script = () => undefined;
  contents.loading = false;
  contents.isLoading = () => contents.loading;
  contents.debugger.sendCommand = async (method, params) => script(method, params) ?? sendCommand(method, params);
  const later = (fn) => setTimeout(fn, 5);
  const within = (promise, ms = 1000) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve('still waiting'), ms))]);

  script = (method) => {
    if (method !== 'Page.navigateToHistoryEntry') return undefined;
    contents.loading = true;
    later(() => {
      contents.emit('did-fail-load', {}, -3, '', 'https://slow.example/', true);
      later(() => { contents.url = 'https://previous.example/'; contents.loading = false; contents.emit('did-finish-load'); });
    });
    return {};
  };
  assert.equal((await controller.back()).url, 'https://previous.example/', 'leaving a page that was still loading');

  script = (method) => {
    if (method !== 'Page.navigate') return undefined;
    contents.loading = true;
    later(() => { contents.url = 'https://newer.example/'; contents.loading = false; contents.emit('did-finish-load'); });
    return { errorText: 'net::ERR_ABORTED' };
  };
  assert.equal((await controller.navigate('https://first.example/')).url, 'https://newer.example/', 'replaced by a newer navigation');

  contents.url = 'https://kept.example/';
  script = (method) => method === 'Page.navigate' ? { errorText: 'net::ERR_ABORTED' } : undefined;
  const stopped = await within(controller.navigate('https://stopped.example/'));
  assert.equal(stopped.url, 'https://kept.example/', 'stopped before it committed, nothing else loading');

  script = (method) => {
    if (method !== 'Page.navigate') return undefined;
    contents.loading = true;
    later(() => {
      contents.url = 'https://half.example/';
      contents.emit('did-fail-load', {}, -3, '', 'https://half.example/', true);
      later(() => { contents.loading = false; contents.emit('did-stop-loading'); });
    });
    return {};
  };
  const halfway = await within(controller.navigate('https://half.example/'));
  assert.equal(halfway.url, 'https://half.example/', 'committed page stopped mid-load');

  script = (method) => {
    if (method !== 'Page.navigate') return undefined;
    later(() => contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://missing.example/', true));
    return {};
  };
  await assert.rejects(controller.navigate('https://missing.example/'), /Navigation failed \(-105\): ERR_NAME_NOT_RESOLVED/);
  script = (method) => {
    if (method !== 'Page.navigate') return undefined;
    later(() => contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://missing.example/', true));
    return {};
  };
  const missing = await controller.navigate('https://missing.example/').then(() => null, (error) => error);
  assert.equal(missing.code, 'ERR_NAME_NOT_RESOLVED');
  script = (method) => method === 'Page.navigate' ? { errorText: 'net::ERR_CONNECTION_REFUSED' } : undefined;
  const refused = await controller.navigate('https://refused.example/').then(() => null, (error) => error);
  assert.match(refused.message, /Navigation failed: net::ERR_CONNECTION_REFUSED/);
  assert.equal(refused.code, 'ERR_CONNECTION_REFUSED');
});

test('a failure event arriving before the navigation command answers does not become an unhandled rejection', async () => {
  const { contents, controller } = browserFixture();
  const sendCommand = contents.debugger.sendCommand.bind(contents.debugger);
  contents.debugger.sendCommand = async (method, params) => {
    if (method !== 'Page.navigate') return sendCommand(method, params);
    contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://missing.example/', true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return {};
  };
  const unhandled = [];
  const listener = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  try {
    await assert.rejects(controller.navigate('https://missing.example/'), /ERR_NAME_NOT_RESOLVED/);
    await new Promise((resolve) => setTimeout(resolve, 30));
  } finally {
    process.removeListener('unhandledRejection', listener);
  }
  assert.deepEqual(unhandled, []);
});

test('loading state rides did-start/stop-loading pushes and reload and stop reach the page', async () => {
  const { calls, contents, controller, states } = browserFixture();
  controller.show();
  states.length = 0;
  contents.loading = true;
  contents.emit('did-start-loading');
  assert.equal(states.at(-1).loading, true);
  contents.loading = false;
  contents.emit('did-stop-loading');
  assert.equal(states.at(-1).loading, false);

  contents.url = 'https://current.example/';
  contents.reloadNow = () => {
    contents.loading = true;
    contents.emit('did-start-loading');
    setTimeout(() => {
      contents.loading = false;
      contents.emit('did-stop-loading');
      contents.emit('did-finish-load');
    }, 5);
  };
  const reloaded = await controller.reload();
  assert.equal(reloaded.loading, false);
  assert.deepEqual(calls.filter(([method]) => method === 'reload'), [['reload']]);
  assert.deepEqual(states.map((state) => state.loading).slice(2), [true, false, false]);

  contents.url = 'about:blank';
  calls.length = 0;
  await controller.reload();
  assert.deepEqual(calls.filter(([method]) => method === 'reload'), [], 'blank page reload is a no-op');

  contents.loading = true;
  contents.stopNow = () => {
    contents.loading = false;
    contents.emit('did-fail-load', {}, -3, '', 'https://current.example/', true);
    contents.emit('did-stop-loading');
  };
  const halted = await controller.stop();
  assert.equal(halted.loading, false);
  assert.deepEqual(calls.filter(([method]) => method === 'stop'), [['stop']]);

  const gone = browserFixture();
  assert.equal(gone.controller.stop().loading, false);
  assert.deepEqual(gone.calls.filter(([method]) => method === 'stop'), []);
});

test('a reload cancelled by stop settles at did-stop-loading without waiting for failure or timeout', async () => {
  const { contents, controller } = browserFixture();
  controller.show();
  contents.url = 'https://current.example/';
  contents.reloadNow = () => {
    contents.loading = true;
    contents.emit('did-start-loading');
  };
  contents.stopNow = () => {
    contents.loading = false;
    contents.emit('did-stop-loading');
  };
  const pending = controller.reload();
  const within = (promise, ms = 500) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve('still waiting'), ms))]);
  assert.equal(await within(pending), 'still waiting', 'reload is stalled on the response');
  await controller.stop();
  const result = await within(pending);
  assert.notEqual(result, 'still waiting', 'stopped reload settles promptly');
  assert.equal(result.loading, false);
});

test('a navigation cancelled by stop settles at did-stop-loading as success', async () => {
  const { contents, controller } = browserFixture();
  const sendCommand = contents.debugger.sendCommand.bind(contents.debugger);
  contents.debugger.sendCommand = async (method, params) => {
    if (method !== 'Page.navigate') return sendCommand(method, params);
    contents.loading = true;
    contents.emit('did-start-loading');
    return new Promise(() => {});
  };
  contents.stopNow = () => {
    contents.loading = false;
    contents.emit('did-stop-loading');
  };
  const pending = controller.navigate('https://hung.example/');
  await new Promise((resolve) => setTimeout(resolve, 20));
  await controller.stop();
  const outcome = await pending;
  assert.equal(typeof outcome.url, 'string', 'stopped navigation settles even while the navigation command never answers');
});

test('a timed-out load stops the page and rejects without waiting on the navigation command', async (t) => {
  const { contents, controller } = browserFixture();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sendCommand = contents.debugger.sendCommand.bind(contents.debugger);
  contents.debugger.sendCommand = async (method, params) => {
    if (method !== 'Page.navigate') return sendCommand(method, params);
    contents.loading = true;
    contents.emit('did-start-loading');
    return new Promise(() => {});
  };
  let stops = 0;
  contents.stopNow = () => {
    stops += 1;
    contents.loading = false;
    contents.emit('did-stop-loading');
  };
  const pending = controller.navigate('https://hang.example/');
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(30_000);
  const outcome = await Promise.race([
    pending.then(() => 'resolved', (error) => error),
    new Promise((resolve) => setImmediate(() => resolve('still waiting'))),
  ]);
  assert.notEqual(outcome, 'still waiting');
  assert.equal(outcome.code, 'TIMEOUT');
  assert.equal(stops, 1, 'the deadline stops the still-loading page so loading settles to false');
});

test('a replaced navigation disarms its deadline: it never stops the replacing load or reports TIMEOUT', async (t) => {
  const { contents, controller } = browserFixture();
  controller.show();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sendCommand = contents.debugger.sendCommand.bind(contents.debugger);
  contents.debugger.sendCommand = async (method, params) => {
    if (method !== 'Page.navigate') return sendCommand(method, params);
    contents.loading = true;
    contents.emit('did-start-loading');
    if (params.url.endsWith('/b')) return {};
    return new Promise(() => {});
  };
  let stops = 0;
  contents.stopNow = () => {
    stops += 1;
    contents.loading = false;
    contents.emit('did-stop-loading');
  };
  const first = controller.navigate('https://fixture.test/a');
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(29_000);
  const second = controller.navigate('https://fixture.test/b');
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(2_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stops, 0, 'the superseded navigation has no deadline left that could stop the load in flight');
  const firstOutcome = await Promise.race([first.then(() => 'resolved', (error) => error), new Promise((resolve) => setImmediate(() => resolve('unsettled')))]);
  assert.notEqual(firstOutcome?.code, 'TIMEOUT', 'a replaced navigation never reports TIMEOUT');
  const bAt31 = await Promise.race([second.then(() => 'resolved', (error) => error), new Promise((resolve) => setImmediate(() => resolve('unsettled')))]);
  assert.equal(bAt31, 'unsettled', 'B is still waiting on its own load at 31s');
  t.mock.timers.tick(28_000);
  const secondOutcome = await second.then(() => null, (error) => error);
  assert.equal(secondOutcome?.code, 'TIMEOUT', 'B owns its own deadline');
  assert.equal(stops, 1, 'exactly one stop, fired by B’s own deadline');
  await first;
});

test('a cancellation event never disarms the deadline of the load in flight', async (t) => {
  const { contents, controller } = browserFixture();
  controller.show();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sendCommand = contents.debugger.sendCommand.bind(contents.debugger);
  contents.debugger.sendCommand = async (method, params) => {
    if (method !== 'Page.navigate') return sendCommand(method, params);
    contents.loading = true;
    contents.emit('did-start-loading');
    return new Promise(() => {});
  };
  let stops = 0;
  contents.stopNow = () => {
    stops += 1;
    contents.loading = false;
    contents.emit('did-stop-loading');
  };
  const pending = controller.navigate('https://fixture.test/a');
  await new Promise((resolve) => setImmediate(resolve));
  contents.emit('did-fail-load', {}, -3, 'net::ERR_ABORTED', 'https://fixture.test/b', true);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(29_000);
  assert.equal(stops, 0, 'a stray cancellation must not stop the load before its own deadline');
  const atDeadline = await Promise.race([pending.then(() => 'resolved', (error) => error), new Promise((resolve) => setImmediate(() => resolve('unsettled')))]);
  assert.equal(atDeadline, 'unsettled', 'the load is still waiting at 29s');
  t.mock.timers.tick(2_000);
  const outcome = await pending.then(() => null, (error) => error);
  assert.equal(outcome?.code, 'TIMEOUT', 'its own deadline still fires and stops the load');
  assert.equal(stops, 1, 'exactly one stop, fired by the deadline that owns the load');
});

test('a page that stops loading before its deadline does not get stopped again at 30 seconds', async (t) => {
  const { contents, controller } = browserFixture();
  controller.show();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  contents.url = 'https://current.example/';
  contents.reloadNow = () => {
    contents.loading = true;
    contents.emit('did-start-loading');
  };
  contents.stopNow = () => {
    contents.loading = false;
    contents.emit('did-stop-loading');
  };
  const pending = controller.reload();
  await new Promise((resolve) => setImmediate(resolve));
  await controller.stop();
  await pending;
  let extra = 0;
  const before = contents.stopNow;
  contents.stopNow = () => { extra += 1; before(); };
  contents.loading = false;
  t.mock.timers.tick(31_000);
  assert.equal(extra, 0, 'a settled wait leaves no timer that would stop a quiet or re-loading page');
});

test('browser IPC turns navigation failures into Chinese results and stop is not a failure', async () => {
  const browserIpc = require('../desktop/main/browserIpc');
  for (const [error, expected] of [
    [Object.assign(new Error('Navigation failed (-105): net::ERR_NAME_NOT_RESOLVED'), { code: 'ERR_NAME_NOT_RESOLVED' }), { code: 'ERR_NAME_NOT_RESOLVED', message: '找不到这个网站，看看网址有没有打错。' }],
    [Object.assign(new Error('Navigation failed (-102): net::ERR_CONNECTION_REFUSED'), { code: 'ERR_CONNECTION_REFUSED' }), { code: 'ERR_CONNECTION_REFUSED', message: '连不上这个网站，过一会儿再试。' }],
    [Object.assign(new Error('Navigation failed (-118): net::ERR_TIMED_OUT'), { code: 'ERR_TIMED_OUT' }), { code: 'ERR_TIMED_OUT', message: '网站太久没回应，过一会儿再试。' }],
    [Object.assign(new Error('Navigation failed (-109): net::ERR_INTERNET_DISCONNECTED'), { code: 'ERR_INTERNET_DISCONNECTED' }), { code: 'ERR_INTERNET_DISCONNECTED', message: '这台电脑没连上网，连上以后再试。' }],
    [Object.assign(new Error('Navigation failed (-200): net::ERR_CERT_COMMON_NAME_INVALID'), { code: 'ERR_CERT_COMMON_NAME_INVALID' }), { code: 'ERR_CERT_COMMON_NAME_INVALID', message: '这个网站的安全证书有问题，为了安全没有打开。' }],
    [Object.assign(new Error('Navigation failed (-310): net::ERR_TOO_MANY_REDIRECTS'), { code: 'ERR_TOO_MANY_REDIRECTS' }), { code: 'ERR_TOO_MANY_REDIRECTS', message: '网页没有打开（错误码 ERR_TOO_MANY_REDIRECTS）。' }],
    [Object.assign(new Error('Navigation failed (-107): net::ERR_SSL_PROTOCOL_ERROR'), { code: 'ERR_SSL_PROTOCOL_ERROR' }), { code: 'ERR_SSL_PROTOCOL_ERROR', message: '网页没有打开（错误码 ERR_SSL_PROTOCOL_ERROR）。' }],
  ]) {
    const handlers = new Map();
    const ipcMain = { handle: (channel, handler) => handlers.set(channel, handler) };
    browserIpc(ipcMain, { navigate: async () => { throw error; }, back: async () => { throw error; } });
    for (const channel of ['browser:navigate', 'browser:back']) {
      const result = await handlers.get(channel)(null, 'https://x.example');
      assert.deepEqual(JSON.parse(JSON.stringify(result)), { ok: false, error: expected });
      assert.equal(result instanceof Error, false);
    }
  }

  const handlers = new Map();
  browserIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, {
    navigate: async () => ({ url: 'https://ok.example/', loading: false }),
    stop: async () => ({ url: 'https://ok.example/', loading: false }),
  });
  assert.deepEqual(await handlers.get('browser:navigate')(null, 'https://ok.example/'), { ok: true, state: { url: 'https://ok.example/', loading: false } });
  assert.deepEqual(await handlers.get('browser:stop')(null), { ok: true, state: { url: 'https://ok.example/', loading: false } });
});

test('drag preview captures the existing page once without CDP, navigation or visibility changes', async () => {
  const { calls, controller, contents, states, view } = browserFixture();
  controller.setBounds({ x: 30, y: 40, width: 640, height: 480 });
  controller.show();
  contents.url = 'https://example.test/reading';
  const before = controller.getState(), stateCount = states.length;
  let captures = 0;
  contents.capturePage = async () => {
    captures++;
    return { isEmpty: () => false, toDataURL: () => 'data:image/png;base64,cG5n' };
  };
  assert.deepEqual(await controller.capturePreview(), { ok: true, value: 'data:image/png;base64,cG5n' });
  assert.equal(captures, 1);
  assert.deepEqual(calls, []);
  assert.equal(contents.debugger.isAttached(), false);
  assert.deepEqual(controller.getState(), before);
  assert.equal(states.length, stateCount);
  assert.equal(view.visible, true);
  assert.equal(contents.destroyed, false);
});

test('drag preview failures resolve ordinary serializable errors and never create a missing view', async () => {
  const { controller, contents, viewOptions } = browserFixture();
  const unavailable = { ok: false, error: { code: 'browser_unavailable', message: '当前没有可截取的网页。' } };
  assert.deepEqual(await controller.capturePreview(), unavailable);
  assert.equal(viewOptions(), undefined);
  controller.show();
  contents.destroyed = true;
  assert.deepEqual(await controller.capturePreview(), unavailable);
  contents.destroyed = false;
  contents.capturePage = async () => ({ isEmpty: () => true, toDataURL() { throw new Error('empty image must not encode'); } });
  assert.deepEqual(await controller.capturePreview(), { ok: false, error: { code: 'capture_empty', message: '这次没有截到网页画面。' } });
  contents.capturePage = async () => { throw Object.assign(new Error('UnknownVizError'), { code: 'native-only' }); };
  const failure = await controller.capturePreview();
  assert.deepEqual(failure, { ok: false, error: { code: 'capture_failed', message: '这次没能截取网页，仍可继续拖动。' } });
  assert.deepEqual(JSON.parse(JSON.stringify(failure)), failure);
  assert.equal(failure instanceof Error, false);
  assert.equal(controller.getState().visible, true);
});

test('browser refs are not reused after navigation and external inputs fail at the controller boundary', async () => {
  const { calls, controller, contents } = browserFixture();
  const first = await controller.snapshot();
  assert.match(first.text, /button "Reveal" \[ref=e1\]/);
  contents.emit('did-start-navigation');
  const second = await controller.snapshot();
  assert.match(second.text, /button "Reveal" \[ref=e3\]/);
  await assert.rejects(controller.click('e1'), /Unknown or stale browser ref/);
  await controller.click('e3');
  assert.deepEqual(calls.filter(([method]) => method === 'DOM.getBoxModel').at(-1), [
    'DOM.getBoxModel', { backendNodeId: 11 },
  ]);
  await assert.rejects(controller.navigate('file:///tmp/secret'), /HTTP\(S\)/);
  assert.equal(await controller.navigate('file:///tmp/secret').then(() => null, (error) => error.code), 'ERR_INVALID_URL', 'user-facing invalid URLs carry the Chromium code, internal TypeErrors do not');
  assert.throws(
    () => controller.setBounds({ x: -1, y: 0, width: 1, height: 1 }),
    /non-negative positions/,
  );
});

test('a snapshot started before navigation cannot restore stale refs', async () => {
  const { controller, contents } = browserFixture();
  await controller.snapshot();
  const sendCommand = contents.debugger.sendCommand.bind(contents.debugger);
  let releaseSnapshot;
  contents.debugger.sendCommand = async (method, params) => {
    if (method !== 'Accessibility.getFullAXTree') return sendCommand(method, params);
    return new Promise((resolve) => { releaseSnapshot = resolve; });
  };

  const pending = controller.snapshot();
  contents.emit('did-start-navigation');
  releaseSnapshot({
    nodes: [{
      nodeId: 'old-button', backendDOMNodeId: 91,
      role: { value: 'button' }, name: { value: 'Old page' },
    }],
  });
  await assert.rejects(pending, /snapshot became stale during navigation/);
  await assert.rejects(controller.click('e1'), /Unknown or stale browser ref/);

  contents.debugger.sendCommand = sendCommand;
  const current = await controller.snapshot();
  assert.match(current.text, /button "Reveal" \[ref=e3\]/);
  await controller.click('e3');
});

test('ref actions stop before input when navigation invalidates an awaited target lookup', async () => {
  for (const action of ['click', 'fill', 'type']) {
    const { calls, controller, contents } = browserFixture();
    const snapshot = await controller.snapshot();
    const ref = snapshot.text.match(/button "Reveal" \[ref=(e\d+)\]/)[1];
    const sendCommand = contents.debugger.sendCommand.bind(contents.debugger);
    const waitMethod = action === 'click' ? 'DOM.getBoxModel' : 'DOM.focus';
    let release;
    let reached;
    const commandReached = new Promise((resolve) => { reached = resolve; });
    contents.debugger.sendCommand = (method, params) => {
      if (method !== waitMethod) return sendCommand(method, params);
      calls.push([method, params]);
      reached();
      return new Promise((resolve) => { release = resolve; });
    };

    const pending = controller[action](ref, 'old-page-value');
    await commandReached;
    contents.emit('did-start-navigation');
    release(action === 'click'
      ? { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } }
      : {});

    await assert.rejects(pending, /action became stale during navigation/);
    assert.equal(calls.some(([method]) => method.startsWith('Input.')), false);
  }
});

test('multi-step ref actions stop remaining input after navigation', async () => {
  for (const action of ['click', 'fill']) {
    const { calls, controller, contents } = browserFixture();
    const snapshot = await controller.snapshot();
    const ref = snapshot.text.match(/button "Reveal" \[ref=(e\d+)\]/)[1];
    const sendCommand = contents.debugger.sendCommand.bind(contents.debugger);
    let release;
    let reached;
    const commandReached = new Promise((resolve) => { reached = resolve; });
    contents.debugger.sendCommand = (method, params) => {
      const firstInput = method.startsWith('Input.')
        && !calls.some(([called]) => called.startsWith('Input.'));
      if (!firstInput) return sendCommand(method, params);
      calls.push([method, params]);
      reached();
      return new Promise((resolve) => { release = resolve; });
    };

    const pending = controller[action](ref, 'old-page-value');
    await commandReached;
    contents.emit('did-start-navigation');
    release({});

    await assert.rejects(pending, /action became stale during navigation/);
    const inputs = calls.filter(([method]) => method.startsWith('Input.'));
    assert.equal(inputs.length, 1);
    if (action === 'click') assert.equal(inputs[0][1].type, 'mouseMoved');
    if (action === 'fill') assert.equal(inputs.some(([method]) => method === 'Input.insertText'), false);
  }
});

test('preload exposes the documented browser IPC contract and removable state subscription', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'desktop', 'preload', 'index.js'), 'utf8');
  const calls = [];
  const listeners = new Map();
  const removed = [];
  let api, previewResult, popoutResult;
  vm.runInNewContext(source, {
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
      ipcRenderer: {
        invoke: (...args) => { calls.push(args); return args[0] === 'browser:capture-preview' ? Promise.resolve(previewResult) : args[0].startsWith('browser:popout-') ? Promise.resolve(popoutResult) : undefined; },
        on: (channel, listener) => { listeners.set(channel, listener); },
        removeListener: (channel, listener) => { removed.push([channel, listener]); },
      },
    }),
  });

  await api.getBrowserState();
  await api.showBrowser();
  await api.hideBrowser();
  await api.setBrowserBounds({ x: 1, y: 2, width: 3, height: 4 });
  await api.navigateBrowser('https://example.test');
  await api.goBackBrowser();
  await api.reloadBrowser();
  await api.stopBrowser();
  assert.deepEqual(calls, [
    ['browser:get-state'], ['browser:show'], ['browser:hide'],
    ['browser:set-bounds', { x: 1, y: 2, width: 3, height: 4 }],
    ['browser:navigate', 'https://example.test'], ['browser:back'],
    ['browser:reload'], ['browser:stop'],
  ]);
  for (const result of [{ ok: true, value: 'data:image/png;base64,cG5n' }, { ok: false, error: { code: 'capture_failed', message: '这次没能截取网页。' } }]) {
    previewResult = result;
    assert.deepEqual(await api.captureBrowserPreview(), result);
    assert.deepEqual(calls.at(-1), ['browser:capture-preview']);
  }

  let received;
  const unsubscribe = api.onBrowserState((state) => { received = state; });
  const listener = listeners.get('browser:state');
  listener({}, { visible: true });
  assert.deepEqual(received, { visible: true });
  unsubscribe();
  assert.equal(removed[0][0], 'browser:state');
  assert.equal(removed[0][1], listener);
  for (const result of [{ ok: true, value: { open: true } }, { ok: false, error: { code: 'popout_changed', message: '浏览区窗口已经变了。' } }]) {
    popoutResult = result;
    for (const [method, channel, args] of [
      ['getBrowserPopoutState', 'browser:popout-state', []], ['recallBrowserPopout', 'browser:popout-recall', []],
      ['finishBrowserPopoutReturn', 'browser:popout-returned', [7]], ['focusBrowserPopout', 'browser:popout-focus', []],
    ]) {
      assert.deepEqual(await api[method](...args), result);
      assert.deepEqual(calls.at(-1), [channel, ...args]);
    }
  }
  for (const [method, channel] of [['onBrowserPopoutState', 'browser:popout-state'], ['onBrowserPopoutReturn', 'browser:popout-return']]) {
    let received;
    const off = api[method](value => { received = value; }), listener = listeners.get(channel), value = { id: 7, open: false };
    listener({ privateSender: 'not exposed' }, value);
    assert.equal(received, value); off(); assert.deepEqual(removed.at(-1), [channel, listener]);
  }
});

test('desktop main binds each browser IPC channel to the controller owner', async t => {
  const handlers = new Map(), appEvents = new Map();
  const calls = [];
  let ready;
  let browser;
  let server;
  let lifecycle;
  class Controller {
    constructor() { browser = this; }
    getState() { calls.push(['state']); return 'state'; }
    show() { calls.push(['show']); return 'show'; }
    hide() { calls.push(['hide']); return 'hide'; }
    setBounds(value) { calls.push(['bounds', value]); return 'bounds'; }
    navigate(value) { calls.push(['navigate', value]); return 'navigate'; }
    back() { calls.push(['back']); return 'back'; }
    reload() { calls.push(['reload']); return 'reload'; }
    stop() { calls.push(['stop']); return 'stop'; }
    capturePreview() { calls.push(['capture-preview']); return Promise.resolve(this.previewResult); }
    destroy() {
      assert.equal(lifecycle.child.isDestroyed(), true, 'before-quit must close the popout before destroying the browser');
      assert.deepEqual(lifecycle.main.views, [lifecycle.view], 'the original view must be on main before browser destruction');
      lifecycle.controller.destroy();
    }
  }
  const mainContents = {}, popoutOwner = {
    getState() { calls.push(['popout-state']); return { open: true }; },
    recall() { calls.push(['popout-recall']); return { ok: true }; },
    finishReturn(id) { calls.push(['popout-returned', id]); return { ok: true }; },
    focus() { calls.push(['popout-focus']); return { ok: true }; },
  };
  class Server {
    constructor(controller) { assert.equal(controller, browser); server = this; this.window = { webContents: mainContents }; this.browserPopout = popoutOwner; }
    async prepare() {}
    launch() {}
    stop() { lifecycle.popout.closeNow(); }
  }
  const electron = {
    app: {
      setName() {}, setPath() {}, setAboutPanelOptions() {},
      requestSingleInstanceLock: () => true,
      whenReady: () => ({ then: (callback) => { ready = callback; } }),
      getPath: () => '/app',
      on: (name, listener) => appEvents.set(name, listener),
      getVersion: () => '0.2.0',
    },
    dialog: {},
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    Menu: { setApplicationMenu() {} },
    shell: {},
    WebContentsView: class {},
  };
  const inert = class {};
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'desktop', 'main', 'index.js'), 'utf8'), {
    process: { env: {} },
    URL,
    require: (name) => {
      if (name === 'electron') return electron;
      if (name === 'node:path') return path;
      if (name === 'node:fs') return { mkdirSync() {} };
      if (name === './AppIdentity') return require('../desktop/main/AppIdentity');
      if (name === './appInstallVersion') return require('../desktop/main/appInstallVersion');
      if (name === './BrowserController') return Controller;
      if (name === './browserIpc') return require('../desktop/main/browserIpc');
      if (name === './ServerProcess') return Server;
      if (name === './AppLoginItem') return class { sync() {} read() {} set() {} };
      if (name === './registerAppSettingsHandlers') return require('../desktop/main/registerAppSettingsHandlers');
      if (name === './registerDeviceHandlers') return require('../desktop/main/registerDeviceHandlers');
      if (name === './registerProfileHandlers') return require('../desktop/main/registerProfileHandlers');
      if (name === './registerCallHandlers') return require('../desktop/main/registerCallHandlers');
      if (name === './openMicrophoneSettings') return require('../desktop/main/openMicrophoneSettings');
      if (name === './registerLoginLinkHandlers') return require('../desktop/main/registerLoginLinkHandlers');
      if (name === './CallWindow') return class { devicesChanged() {} hangUp() {} };
      if (name === './DeviceService') return class extends inert { hubDevices() { return []; } setLinkService() {} setMemberKeyStore() {} };
      if (name === './DeviceLinkService') return class extends inert { setMemberOffer() {} };
      if (name === './RemotePhoneDoor') return class extends inert { changed() {} };
      if (name === './buildMenu') return () => [];
      if (name === './prepareUserDataDirectory') return () => {};
      if (name === './ImportService') return class { cancelCompression() {} };
      return inert;
    },
  });
  await ready();

  assert.equal(await handlers.get('browser:get-state')(), 'state');
  assert.equal(await handlers.get('browser:show')(), 'show');
  assert.equal(await handlers.get('browser:hide')(), 'hide');
  assert.equal(await handlers.get('browser:set-bounds')(null, { x: 1 }), 'bounds');
  assert.deepEqual(await handlers.get('browser:navigate')(null, 'https://example.test'), { ok: true, state: 'navigate' });
  assert.deepEqual(await handlers.get('browser:back')(), { ok: true, state: 'back' });
  assert.deepEqual(await handlers.get('browser:reload')(), { ok: true, state: 'reload' });
  assert.deepEqual(await handlers.get('browser:stop')(), { ok: true, state: 'stop' });
  assert.deepEqual(calls, [
    ['state'], ['show'], ['hide'], ['bounds', { x: 1 }],
    ['navigate', 'https://example.test'], ['back'], ['reload'], ['stop'],
  ]);
  browser.navigate = () => { const failure = new Error('Navigation failed (-105): net::ERR_NAME_NOT_RESOLVED'); failure.code = 'ERR_NAME_NOT_RESOLVED'; throw failure; };
  assert.deepEqual(await handlers.get('browser:navigate')(null, 'https://missing.example'), {
    ok: false, error: { code: 'ERR_NAME_NOT_RESOLVED', message: '找不到这个网站，看看网址有没有打错。' },
  });
  browser.navigate = () => { const failure = new TypeError('browser URL must be an absolute HTTP(S) URL without credentials'); failure.code = 'ERR_INVALID_URL'; throw failure; };
  assert.deepEqual(await handlers.get('browser:navigate')(null, 'http://['), {
    ok: false, error: { code: 'ERR_INVALID_URL', message: '找不到这个网站，看看网址有没有打错。' },
  });
  browser.back = () => { throw new TypeError('an internal mistake, not the user\'s address'); };
  assert.deepEqual(await handlers.get('browser:back')(), {
    ok: false, error: { code: 'UNKNOWN', message: '网页没有打开（错误码 UNKNOWN）。' },
  });
  for (const result of [{ ok: true, value: 'data:image/png;base64,cG5n' }, { ok: false, error: { code: 'capture_failed', message: '这次没能截取网页。' } }]) {
    browser.previewResult = result;
    assert.deepEqual(await handlers.get('browser:capture-preview')(), result);
    assert.deepEqual(calls.at(-1), ['capture-preview']);
  }
  const event = { sender: mainContents };
  for (const [channel, args] of [['browser:popout-state', []], ['browser:popout-recall', []], ['browser:popout-returned', [7]], ['browser:popout-focus', []]]) {
    const before = calls.length;
    const denied = await handlers.get(channel)({ sender: {} }, ...args);
    assert.equal(denied.ok, false); assert.equal(denied.error.code, 'popout_sender'); assert.equal(calls.length, before);
    assert.equal((await handlers.get(channel)(event, ...args)).ok, true);
  }
  assert.deepEqual(calls.slice(-4), [['popout-state'], ['popout-recall'], ['popout-returned', 7], ['popout-focus']]);
  popoutOwner.focus = () => { throw Object.assign(new Error('不能聚焦'), { code: 'not bridged as Error' }); };
  assert.deepEqual(JSON.parse(JSON.stringify(await handlers.get('browser:popout-focus')(event))), { ok: false, error: { code: 'popout_failed', message: '不能聚焦' } });

  await t.test('before-quit closes the popout and reattaches its view before destruction without recreating a view', async () => {
    lifecycle = browserFixture();
    const main = server.window;
    main.views = [];
    main.isDestroyed = () => false;
    main.contentView = {
      addChildView(view) { main.views.push(view); },
      removeChildView(view) { main.views.splice(main.views.indexOf(view), 1); },
    };
    class Window extends EventEmitter {
      constructor() {
        super(); this.views = []; this.destroyed = false;
        this.webContents = new EventEmitter(); this.webContents.setWindowOpenHandler = () => {};
        this.contentView = {
          addChildView: view => this.views.push(view),
          removeChildView: view => this.views.splice(this.views.indexOf(view), 1),
        };
      }
      isDestroyed() { return this.destroyed; }
      destroy() {
        assert.deepEqual(main.views, [lifecycle.view], 'child destruction must follow reattachment to main contentView');
        this.destroyed = true; this.emit('closed');
      }
    }
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'desktop/main/BrowserPopout.js'), 'utf8'), {
      module,
      require: name => name === 'electron' ? { BrowserWindow: Window } : require(path.join(ROOT, 'desktop/main', name)),
    });
    lifecycle.main = main;
    lifecycle.controller.attachWindow(main);
    lifecycle.popout = new module.exports({ browserController: lifecycle.controller, onState() {}, onReturn() {} });
    lifecycle.popout.attachMainWindow(main);
    lifecycle.child = lifecycle.popout.create({ webPreferences: {} });
    assert.deepEqual(lifecycle.child.views, [lifecycle.view]);
    assert.equal(lifecycle.created(), 1);
    let prevented = false, quits = 0;
    electron.app.quit = () => { quits += 1; };
    appEvents.get('before-quit')({ preventDefault() { prevented = true; } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(prevented, true);
    assert.equal(lifecycle.child.isDestroyed(), true);
    assert.equal(lifecycle.contents.destroyed, true);
    assert.equal(lifecycle.controller.view, null);
    assert.equal(lifecycle.created(), 1, 'before-quit must not recreate a view after destruction');
    assert.equal(quits, 1);
  });
});

test('server window lifecycle attaches and detaches the browser controller', () => {
  let windowOptions;
  const window = { isDestroyed: () => false, webContents: { send() {} } };
  const browser = {
    attached: [],
    detached: 0,
    attachWindow(value) { this.attached.push(value); },
    detachWindow() { this.detached += 1; },
  };
  const electron = {
    app: { getPath: () => '/app' },
    utilityProcess: {},
  };
  const context = {
    AbortController,
    __dirname: path.join(ROOT, 'desktop', 'main'),
    clearTimeout,
    console,
    fetch,
    process: { env: {} },
    module: { exports: {} },
    exports: {},
    setTimeout,
  };
  context.require = (name) => {
    if (name === 'electron') return electron;
    if (name === './BackendWatchdog') return class { start() {} stop() {} };
    if (name === './createMainWindow') return (options) => { windowOptions = options; return window; };
    if (name === './BrowserPopout') return require('../desktop/main/BrowserPopout');
    if (name.startsWith('.')) return () => {};
    return require(name);
  };
  const source = fs.readFileSync(path.join(ROOT, 'desktop', 'main', 'ServerProcess.js'), 'utf8');
  vm.runInNewContext(source, context);
  const ServerProcess = context.module.exports;
  const server = new ServerProcess(browser);

  server.ensureWindow();
  assert.deepEqual(browser.attached, [window]);
  windowOptions.onClosed();
  assert.equal(browser.detached, 1);
  assert.equal(server.window, null);
});

test('desktop prepare leaves roster creation to the server process', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-desktop-prepare-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userData = path.join(root, 'user-data');
  const electron = {
    app: { getPath: (name) => (name === 'userData' ? userData : path.join(root, 'home')) },
    utilityProcess: {},
  };
  const context = {
    AbortController,
    __dirname: path.join(ROOT, 'desktop', 'main'),
    clearTimeout,
    console,
    fetch,
    process: { env: {} },
    module: { exports: {} },
    exports: {},
    setTimeout,
  };
  context.require = (name) => {
    if (name === 'electron') return electron;
    if (name === './BackendWatchdog') return class { start() {} stop() {} };
    if (name === './createMainWindow') return () => {};
    if (name === './findOpenPort') return async () => 43210;
    if (name.startsWith('.')) return require(path.join(ROOT, 'desktop', 'main', name));
    return require(name);
  };
  const source = fs.readFileSync(path.join(ROOT, 'desktop', 'main', 'ServerProcess.js'), 'utf8');
  vm.runInNewContext(source, context);
  const server = new context.module.exports({ attachWindow() {}, detachWindow() {} });

  await server.prepare();

  assert.equal(fs.existsSync(server.agentsFile), false);
  assert.equal(fs.existsSync(server.configFile), true);
  assert.equal(fs.existsSync(server.tokenFile), true);
});

test('App backend receives bundled Pi entry, CLI and auth paths without process-wide Pi variables', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-desktop-login-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userData = path.join(root, 'user-data');
  const modules = path.join(root, 'node_modules');
  const packageDir = path.join(modules, '@earendil-works', 'pi-coding-agent');
  const entry = path.join(packageDir, 'dist', 'index.js');
  const cli = path.join(packageDir, 'dist', 'bundle', 'cli.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(entry, 'export const ModelRuntime = {};\n');
  fs.writeFileSync(cli, '');

  let forkOptions;
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const electron = {
    app: { getPath: () => userData },
    utilityProcess: { fork: (_entry, _args, options) => { forkOptions = options; return child; } },
  };
  const context = {
    AbortController,
    __dirname: path.join(ROOT, 'desktop', 'main'),
    clearTimeout,
    console,
    fetch,
    process: {
      env: { PI_CODING_AGENT_DIR: '/must-not-pass', ELECTRON_RUN_AS_NODE: 'must-not-pass' },
      execPath: path.resolve('/Applications/Mousecrew.app/Electron'),
    },
    module: { exports: {} },
    exports: {},
    setTimeout,
  };
  const localRequire = (name) => {
    if (name === 'electron') return electron;
    if (name === './BackendWatchdog') return class { start() {} stop() {} };
    if (name === './createMainWindow') return () => {};
    if (name === './findOpenPort') return async () => 43210;
    if (name.startsWith('.')) return require(path.resolve(ROOT, 'desktop', 'main', name));
    return require(name);
  };
  localRequire.resolve = (name) => {
    return require.resolve(name);
  };
  localRequire.resolve.paths = name => (
    name === '@earendil-works/pi-coding-agent' ? [modules] : require.resolve.paths(name)
  );
  context.require = localRequire;
  const source = fs.readFileSync(path.join(ROOT, 'desktop', 'main', 'ServerProcess.js'), 'utf8');
  vm.runInNewContext(source, context);
  const server = new context.module.exports({ attachWindow() {}, detachWindow() {} });
  server.waitForHealth = () => {};
  server.launch();

  assert.equal(forkOptions.env.MOUSECREW_LOGIN_PI_ENTRY, entry);
  assert.equal(forkOptions.env.MOUSECREW_LOGIN_PI_CLI, cli);
  assert.equal(forkOptions.env.MOUSECREW_LOGIN_PI_EXECUTABLE, context.process.execPath);
  assert.equal(forkOptions.env.MOUSECREW_LOGIN_PI_AUTH_DIR, path.join(userData, 'pi-agent'));
  assert.equal(Object.hasOwn(forkOptions.env, 'PI_CODING_AGENT_DIR'), false);
  assert.equal(Object.hasOwn(forkOptions.env, 'ELECTRON_RUN_AS_NODE'), false);
});

test('server process maps only fixed browser commands onto the controller', async () => {
  const calls = [];
  const browser = {
    navigate: async (url) => { calls.push(['navigate', url]); return { action: 'navigate' }; },
    back: async () => { calls.push(['back']); return { action: 'back' }; },
    snapshot: async () => { calls.push(['snapshot']); return { action: 'snapshot' }; },
    click: async (ref) => { calls.push(['click', ref]); return { action: 'click' }; },
    fill: async (ref, value) => { calls.push(['fill', ref, value]); return { action: 'fill' }; },
    type: async (ref, value) => { calls.push(['type', ref, value]); return { action: 'type' }; },
    press: async (key) => { calls.push(['press', key]); return { action: 'press' }; },
    screenshot: async () => { calls.push(['screenshot']); return { action: 'screenshot' }; },
    getState: () => { calls.push(['state']); return { action: 'state' }; },
  };
  const electron = { app: { getPath: () => '/app' }, utilityProcess: {} };
  const context = {
    AbortController,
    __dirname: path.join(ROOT, 'desktop', 'main'),
    clearTimeout,
    console,
    fetch,
    process: { env: {} },
    module: { exports: {} },
    exports: {},
    setTimeout,
  };
  context.require = (name) => {
    if (name === 'electron') return electron;
    if (name === './BackendWatchdog') return class { start() {} stop() {} };
    if (name === './createMainWindow') return () => {};
    if (name === './BrowserPopout') return require('../desktop/main/BrowserPopout');
    if (name.startsWith('.')) return () => {};
    return require(name);
  };
  const source = fs.readFileSync(path.join(ROOT, 'desktop', 'main', 'ServerProcess.js'), 'utf8');
  vm.runInNewContext(source, context);
  const server = new context.module.exports(browser);
  const responses = [];
  const child = { postMessage: (message) => responses.push(message) };
  const requests = [
    ['navigate', { url: 'https://example.test/' }], ['back', {}], ['snapshot', {}],
    ['click', { ref: 'e1' }], ['fill', { ref: 'e2', value: 'new' }],
    ['type', { ref: 'e2', value: ' more' }], ['press', { key: 'Enter' }],
    ['screenshot', {}], ['state', {}],
  ];
  for (const [index, [command, args]] of requests.entries()) {
    await server.handleBrowserMessage(child, {
      type: 'browser:request', requestId: `request-${index}`, command, args,
    });
  }
  await server.handleBrowserMessage(child, {
    type: 'browser:request', requestId: 'bad', command: '__proto__', args: {},
  });

  assert.deepEqual(calls, [
    ['navigate', 'https://example.test/'], ['back'], ['snapshot'], ['click', 'e1'],
    ['fill', 'e2', 'new'], ['type', 'e2', ' more'], ['press', 'Enter'],
    ['screenshot'], ['state'],
  ]);
  assert.deepEqual(responses.slice(0, -1).map(({ result }) => result.action), requests.map(([name]) => name));
  assert.match(responses.at(-1).error, /Unknown browser command/);
});
