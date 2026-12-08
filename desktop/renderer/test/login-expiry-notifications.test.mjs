import test from 'node:test';
import assert from 'node:assert/strict';
import notifyLoginExpiries from '../src/loginExpiryNotifications.js';

function fixture({ focusMainWindow } = {}) {
  const notifications = [], opened = [], seen = new Set();
  let focused = 0;
  globalThis.window = { focus() { focused++; } };
  const createNotification = (title, options) => {
    const notification = { title, ...options, close() { notification.closed = true; } };
    notifications.push(notification);
    return notification;
  };
  const sync = agents => notifyLoginExpiries({ agents, seen, createNotification, focusMainWindow, onOpen: id => opened.push(id) });
  return { notifications, opened, seen, sync, focused: () => focused };
}

test('one status batch creates one notification and the same windowId plus since never repeats', () => {
  const h = fixture();
  const agents = {
    one: { displayName: '甲', login: { needed: true, since: '2026-10-23T10:00:00Z' } },
    two: { displayName: '乙', login: { needed: true, since: '2026-10-23T10:00:00Z' } },
  };
  h.sync(agents); h.sync(structuredClone(agents));
  assert.equal(h.notifications.length, 1);
  assert.equal(h.notifications[0].title, 'Claude 登录过期');
  assert.equal(h.notifications[0].body, '甲、乙 要重新登录，消息先攒着');
  agents.one.login.since = '2026-10-23T11:00:00Z';
  h.sync(agents);
  assert.equal(h.notifications.length, 2);
  assert.equal(h.notifications[1].body, '甲 要重新登录，消息先攒着');
});

test('notification click asks the main process to focus the App and opens the first affected window', () => {
  let mainFocuses = 0;
  const h = fixture({ focusMainWindow: () => { mainFocuses++; } });
  h.sync({ one: { displayName: '甲', login: { needed: true, since: '2026-10-23T10:00:00Z' } } });
  h.notifications[0].onclick();
  assert.equal(mainFocuses, 1);
  assert.equal(h.focused(), 0);
  assert.deepEqual(h.opened, ['one']);
  assert.equal(h.notifications[0].closed, true);
});

test('notification click falls back to renderer focus when the bridge is unavailable', () => {
  const h = fixture();
  h.sync({ one: { displayName: '甲', login: { needed: true, since: '2026-10-23T10:00:00Z' } } });
  assert.doesNotThrow(() => h.notifications[0].onclick());
  assert.equal(h.focused(), 1);
  assert.deepEqual(h.opened, ['one']);
  assert.equal(h.notifications[0].closed, true);
});
