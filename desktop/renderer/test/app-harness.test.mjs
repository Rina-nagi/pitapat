import test from 'node:test';
import assert from 'node:assert/strict';
import { appHarness } from './app-harness.mjs';

const local = 'http://127.0.0.1:41001';
const stream = { headers: { Authorization: 'Bearer fixture-local', Accept: 'text/event-stream' } };

test('整 App 底座：假后台没配的事件流不算连上，配了的才回事件流', async t => {
  await appHarness(t);
  await assert.rejects(fetch(`${local}/api/unknown/events`, stream), /Unexpected fixture stream: \/api\/unknown\/events/);
  const login = await fetch(`${local}/api/login/events`, stream);
  assert.equal(login.headers.get('content-type'), 'text/event-stream');
});

test('整 App 底座：用例结束后假 fetch、系统通知、剪贴板、窗口聚焦、桌面桥都还回去', async t => {
  const before = { fetch: globalThis.fetch, Notification: globalThis.Notification, clipboard: Object.getOwnPropertyDescriptor(navigator, 'clipboard'), focus: window.focus, bridge: Object.getOwnPropertyDescriptor(window, 'mousecrew') };
  await t.test('跑一条整 App 用例', async inner => {
    const h = await appHarness(inner);
    assert.ok(h.app('local'));
    assert.notEqual(globalThis.fetch, before.fetch);
  });
  assert.equal(globalThis.fetch, before.fetch);
  assert.equal(globalThis.Notification, before.Notification);
  assert.deepEqual(Object.getOwnPropertyDescriptor(navigator, 'clipboard'), before.clipboard);
  assert.equal(window.focus, before.focus);
  assert.deepEqual(Object.getOwnPropertyDescriptor(window, 'mousecrew'), before.bridge);
  await assert.rejects(fetch(`${local}/api/profile`, { headers: { Authorization: 'Bearer fixture-local' } }), /unexpected fetch in test/);
});
