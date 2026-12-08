import assert from 'node:assert/strict';
import test from 'node:test';
import { act, dispatch, load, mountHook } from './dom-harness.mjs';

const useOverlayDismiss = load('useOverlayDismiss.js');

const element = (tag, parent) => parent.appendChild(document.createElement(tag));
const press = (target, key) => dispatch(target, new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
async function pointer(target) {
  const event = await dispatch(target, new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
  assert.equal(event.defaultPrevented, false);
}
async function focus(target) {
  await act(async () => target.focus());
  assert.ok(document.activeElement === target, 'focus moved to the target');
}

async function fixture(t, { open = true } = {}) {
  const surface = element('div', document.body), trigger = element('button', document.body), outside = element('button', document.body);
  const child = element('button', surface), insideTrigger = element('span', trigger);
  insideTrigger.tabIndex = -1;
  const calls = [];
  trigger.addEventListener('focus', () => calls.push('trigger'));
  const hook = await mountHook(useOverlayDismiss, { open, surface: { current: surface }, trigger: { current: trigger }, onClose: () => calls.push('close') });
  t.after(async () => {
    await hook.unmount();
    for (const node of [surface, trigger, outside]) node.remove();
  });
  return { hook, calls, surface, trigger, outside, child, insideTrigger };
}

test('the shared overlay ignores interior and trigger and closes outside without stealing focus', async t => {
  for (const reach of [pointer, focus]) {
    const h = await fixture(t);
    await reach(h.child);
    await reach(h.insideTrigger);
    assert.deepEqual(h.calls, []);
    await reach(h.outside);
    for (const again of [pointer, focus]) await again(h.outside);
    assert.deepEqual(h.calls, ['close']);
    await h.hook.unmount();
  }
});

test('the shared overlay only listens while open, hands an inner modal its Escape, and returns focus on its own Escape', async t => {
  const closed = await fixture(t, { open: false });
  await pointer(closed.outside);
  await focus(closed.outside);
  assert.equal((await press(closed.child, 'Escape')).defaultPrevented, false);
  assert.deepEqual(closed.calls, []);
  await closed.hook.unmount();

  const h = await fixture(t);
  const inner = element('dialog', h.surface), confirm = element('button', inner);
  inner.showModal();
  assert.equal((await press(confirm, 'Escape')).defaultPrevented, false);
  inner.close();
  assert.equal((await press(h.child, 'Tab')).defaultPrevented, false);
  assert.deepEqual(h.calls, []);
  assert.equal((await press(h.child, 'Escape')).defaultPrevented, true);
  assert.deepEqual(h.calls, ['close', 'trigger']);
  assert.ok(document.activeElement === h.trigger, 'focus returned to the trigger');
  await h.hook.unmount();

  const shut = await fixture(t);
  await shut.hook.rerender({ open: false });
  await pointer(shut.outside);
  assert.deepEqual(shut.calls, []);
  await focus(shut.outside);
  assert.equal((await press(shut.child, 'Escape')).defaultPrevented, false);
  assert.deepEqual(shut.calls, []);
});

test('Escape inside a nested shared overlay closes only that inner layer, then the outer one on the next press', async t => {
  const outer = await fixture(t);
  const innerSurface = element('div', outer.surface), innerTrigger = element('button', outer.surface), innerItem = element('button', innerSurface);
  innerTrigger.addEventListener('focus', () => outer.calls.push('inner trigger'));
  const inner = await mountHook(useOverlayDismiss, { open: true, surface: { current: innerSurface }, trigger: { current: innerTrigger }, onClose: () => outer.calls.push('inner close') });
  t.after(() => inner.unmount());

  assert.equal((await press(innerItem, 'Escape')).defaultPrevented, true);
  assert.deepEqual(outer.calls, ['inner close', 'inner trigger']);
  await inner.rerender({ open: false });

  assert.equal((await press(innerTrigger, 'Escape')).defaultPrevented, true);
  assert.deepEqual(outer.calls, ['inner close', 'inner trigger', 'close', 'trigger']);
  assert.ok(document.activeElement === outer.trigger, 'focus returned to the outer trigger');
});
