const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const CallMini = require('../desktop/main/CallMini');

const SUMMARY = Object.freeze({ phase: 'listening', label: '在听', tone: null, startedAt: 1, muted: false, speaking: false, caption: null, controls: { mute: true, retract: 'none', ended: false } });
const nextTick = () => new Promise(resolve => setImmediate(resolve));

function surface(kind, handlers) {
  const log = [];
  return { kind, handlers, log, state: summary => log.push(['state', summary]), avatar: png => log.push(['avatar', png]),
    show: () => log.push(['show']), hide: () => log.push(['hide']), close: () => log.push(['close']) };
}

function scene({ notch = true } = {}) {
  const app = new EventEmitter();
  const focus = { window: { id: 'main' } };
  const opened = [];
  const opener = kind => (mainWindow, handlers) => {
    const made = kind === 'notch' && !notch ? null : surface(kind, handlers);
    opened.push({ kind, mainWindow, made });
    return made;
  };
  const pressed = [];
  const mini = new CallMini({ app, focusedWindow: () => focus.window, openNotch: opener('notch'), openCapsule: opener('capsule') });
  mini.onPress(action => pressed.push(action));
  return { app, focus, opened, pressed, mini, current: () => opened.at(-1).made };
}

test('the call goes to the notch first and to the top capsule when there is no notch helper', () => {
  const withNotch = scene();
  withNotch.mini.start('main window');
  assert.deepEqual(withNotch.opened.map(({ kind, mainWindow }) => [kind, mainWindow]), [['notch', 'main window']]);
  const without = scene({ notch: false });
  without.mini.start('main window');
  assert.deepEqual(without.opened.map(({ kind }) => kind), ['notch', 'capsule']);
  without.current().handlers.onPress('mute');
  assert.deepEqual(without.pressed, ['mute']);
});

test('the mini call shows while the call window is minimized or the app is in the background, and hides when the app is back', async () => {
  const { app, focus, mini, current } = scene();
  mini.start('main window');
  const notch = current();
  mini.update({ hidden: false, summary: null });
  assert.deepEqual(notch.log, []);
  mini.update({ hidden: false, summary: SUMMARY });
  assert.deepEqual(notch.log, [['state', SUMMARY]]);
  mini.update({ hidden: true, summary: SUMMARY });
  assert.deepEqual(notch.log.slice(1), [['show']]);
  mini.update({ hidden: false, summary: SUMMARY });
  assert.deepEqual(notch.log.slice(2), [['hide']]);
  focus.window = null;
  app.emit('browser-window-blur');
  await nextTick();
  assert.deepEqual(notch.log.slice(3), [['show']]);
  focus.window = { id: 'call' };
  app.emit('browser-window-focus');
  await nextTick();
  assert.deepEqual(notch.log.slice(4), [['hide']]);
});

test('a notch helper that goes away hands the call to the capsule once, with the current state and avatar', () => {
  const { mini, opened, current } = scene();
  mini.start('main window');
  const notch = current();
  mini.avatar('png bytes');
  mini.update({ hidden: true, summary: SUMMARY });
  notch.handlers.onGone();
  const capsule = current();
  assert.deepEqual(opened.map(({ kind }) => kind), ['notch', 'capsule']);
  assert.deepEqual(capsule.log, [['avatar', 'png bytes'], ['state', SUMMARY], ['show']]);
  notch.handlers.onGone();
  capsule.handlers.onGone();
  assert.deepEqual(opened.map(({ kind }) => kind), ['notch', 'capsule']);
  mini.update({ hidden: true, summary: { ...SUMMARY, muted: true } });
  assert.equal(capsule.log.length, 3);
});

test('stopping the mini call closes its surface and stops listening to window focus', async () => {
  const { app, focus, mini, current } = scene();
  mini.start('main window');
  const notch = current();
  mini.update({ hidden: true, summary: SUMMARY });
  mini.stop();
  assert.deepEqual(notch.log.at(-1), ['close']);
  assert.equal(app.listenerCount('browser-window-focus') + app.listenerCount('browser-window-blur'), 0);
  focus.window = null;
  app.emit('browser-window-blur');
  notch.handlers.onGone();
  await nextTick();
  assert.deepEqual(notch.log.at(-1), ['close']);
});
