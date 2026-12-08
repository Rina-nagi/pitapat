import test from 'node:test';
import assert from 'node:assert/strict';
import React, { useState } from 'react';
import { flushSync } from 'react-dom';
import { act, failOnConsoleErrors, idle, load, mount, settled } from './dom-harness.mjs';

const h = React.createElement;
const HtmlFilePreview = load('HtmlFilePreview.jsx');
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

failOnConsoleErrors();

function preview(props) {
  const control = {};
  function Host() {
    const [refresh, setRefresh] = useState(props.refresh ?? 0);
    control.setRefresh = setRefresh;
    return h(HtmlFilePreview, { ...props, refresh });
  }
  return mount(h(Host)).then(view => Object.assign(view, {
    frame: () => view.container.querySelector('iframe'),
    refresh: value => act(async () => { control.setRefresh(value); }),
    refreshNow: value => flushSync(() => control.setRefresh(value)),
  }));
}

test('isolated HTML preview uses only the issued URL with the exact iframe boundary', async () => {
  const calls = [], ready = [], errors = [], held = deferred();
  const service = { preview(location, path, options) { calls.push({ location, path, options }); return held.promise; } };
  const view = await preview({ location: 'disk', path: 'tmp/a.html', service, revision: 3, refresh: 0, onReady: value => ready.push(value), onError: error => errors.push(error) });
  assert.match(view.container.textContent, /正在准备隔开的小页面/);
  assert.equal(calls.length, 1); assert.equal(calls[0].location, 'disk'); assert.equal(calls[0].path, 'tmp/a.html'); assert.equal(calls[0].options.signal.aborted, false);
  await settled(() => held.resolve({ url: 'http://127.0.0.1:42001/preview/first', expiresAt: 'later' }));
  const frame = view.frame();
  assert.equal(frame.getAttribute('src'), 'http://127.0.0.1:42001/preview/first'); assert.equal(frame.getAttribute('sandbox'), 'allow-scripts'); assert.equal(frame.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(frame.hasAttribute('srcdoc'), false); assert.equal(frame.hasAttribute('allow'), false); assert.equal(ready.length, 1);
  assert.doesNotMatch(frame.outerHTML, /srcdoc=|allow-same-origin|allow-popups|allow-top-navigation|allow-forms|allow-modals/);
  assert.doesNotMatch(view.container.textContent, /正在准备/); assert.deepEqual(errors, []);
  await view.unmount();
});

test('refresh and teardown abort the old request; a late old reply cannot replace the new frame', async () => {
  const pending = [], ready = [], errors = [];
  const service = { preview(_location, _path, options) { const held = deferred(); pending.push({ ...held, signal: options.signal }); return held.promise; } };
  const view = await preview({ location: 'disk', path: 'tmp/a.html', service, revision: 0, refresh: 0, onReady: value => ready.push(value.url), onError: error => errors.push(error) });
  await view.refresh(1);
  assert.equal(pending.length, 2); assert.equal(pending[0].signal.aborted, true); assert.equal(pending[1].signal.aborted, false);
  await settled(() => pending[1].resolve({ url: 'http://127.0.0.1:42001/preview/new' }));
  await settled(() => pending[0].resolve({ url: 'http://127.0.0.1:42001/preview/old' }));
  assert.equal(view.frame().getAttribute('src'), 'http://127.0.0.1:42001/preview/new'); assert.deepEqual(ready, ['http://127.0.0.1:42001/preview/new']);
  await view.unmount(); assert.equal(pending[1].signal.aborted, true); assert.deepEqual(errors, []);
});

test('preview works and cancels on close without Promise.withResolvers', async t => {
  const original = Object.getOwnPropertyDescriptor(Promise, 'withResolvers');
  Object.defineProperty(Promise, 'withResolvers', { ...original, value: undefined });
  t.after(() => Object.defineProperty(Promise, 'withResolvers', original));
  const href = 'http://127.0.0.1:42001/preview/example', ready = [], errors = [];
  let signal;
  const service = { preview(_location, _path, options) { signal = options.signal; return Promise.resolve({ url: href }); } };
  const view = await preview({ location: 'disk', path: 'note.html', service, onReady: value => ready.push(value.url), onError: error => errors.push(error) });
  await settled();
  assert.equal(Promise.withResolvers, undefined);
  assert.equal(view.frame().getAttribute('src'), href); assert.equal(view.frame().getAttribute('sandbox'), 'allow-scripts');
  assert.deepEqual(ready, [href]); assert.equal(signal.aborted, false); assert.deepEqual(errors, []);
  await view.unmount(); assert.equal(signal.aborted, true);
});

test('a replaced preview never reports ready after its refresh boundary', async () => {
  const oldUrl = 'http://127.0.0.1:42001/preview/old', newUrl = 'http://127.0.0.1:42001/preview/new';
  const settledBeforeRefresh = [];
  for (let gap = 0; gap <= 6; gap++) {
    const old = deferred(), trace = []; let requests = 0;
    const service = { preview: () => ++requests === 1 ? old.promise : Promise.resolve({ url: newUrl }) };
    const view = await preview({ location: 'home', path: 'note.html', service, refresh: 0, onReady: value => trace.push(value.url), onError: error => trace.push(error) });
    try {
      await act(async () => {
        old.resolve({ url: oldUrl });
        for (let step = 0; step < gap; step++) await Promise.resolve();
        trace.push('refresh'); view.refreshNow(1);
        await idle();
      });
      assert.equal(view.frame().getAttribute('src'), newUrl);
      assert.deepEqual(trace.slice(trace.indexOf('refresh') + 1), [newUrl], `gap ${gap}`);
      settledBeforeRefresh.push(trace.includes(oldUrl));
    } finally { await view.unmount(); }
  }
  assert.ok(settledBeforeRefresh.some(Boolean));
  assert.ok(settledBeforeRefresh.some(value => !value));
});

test('preview failures return their original code to the side-panel owner', async () => {
  const held = deferred(), errors = [];
  const view = await preview({ location: 'home', path: 'page.htm', service: { preview: () => held.promise }, revision: 1, refresh: 0, onReady() {}, onError: error => errors.push(error) });
  const failure = Object.assign(Error('hidden backend path'), { code: 'protected_path', status: 403 });
  await settled(() => held.reject(failure));
  assert.equal(errors[0], failure); assert.ok(!view.frame(), 'no frame after a failed preview');
  await view.unmount();
});
