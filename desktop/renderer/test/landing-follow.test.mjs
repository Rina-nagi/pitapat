import test from 'node:test';
import assert from 'node:assert/strict';
import { act, idle, listenerLedger, load, replaceGlobal } from './dom-harness.mjs';

const followLanding = load('landingFollow.js');

function scene(t) {
  const observers = [], scrolled = [];
  replaceGlobal(t, 'ResizeObserver', class {
    constructor(resize) { this.resize = resize; this.targets = []; observers.push(this); }
    observe(target) { this.targets.push(target); }
    disconnect() { this.stopped = true; }
  });
  const container = document.createElement('div'), above = document.createElement('section'), holder = document.createElement('section');
  const target = document.createElement('div'), below = document.createElement('section');
  holder.append(target); container.append(above, holder, below); document.body.append(container);
  t.after(() => container.remove());
  t.mock.method(HTMLElement.prototype, 'scrollIntoView', function (options) {
    scrolled.push([this, options]);
    if (this === target) container.scrollTop += 200;
  });
  return { container, above, holder, target, below, scrolled, observer: () => observers.at(-1) };
}
const arrive = async (container, node) => act(async () => { container.prepend(node); await idle(); });
const grow = async observer => act(async () => observer.resize());
const fire = async (node, event) => act(async () => { node.dispatchEvent(event); });

test('a landing is put at the top of its scroller and pulled back whenever a child of the scroller grows or a new one arrives', async t => {
  const s = scene(t);
  followLanding(s.container, s.target);
  assert.deepEqual(s.scrolled, [[s.target, { block: 'start' }]], 'aligns the section itself, not the child of the scroller that holds it');
  const observer = s.observer();
  assert.deepEqual(observer.targets, [s.above, s.holder, s.below], 'every direct child of the scroller is watched');
  await grow(observer);
  assert.equal(s.scrolled.length, 2);
  const arrived = document.createElement('section');
  await arrive(s.container, arrived);
  assert.equal(s.scrolled.length, 3, 'a child that only arrives later realigns');
  assert.ok(observer.targets.includes(arrived), 'and its later growth is watched too');
  await act(async () => { arrived.append(document.createElement('p')); await idle(); });
  assert.equal(s.scrolled.length, 3, 'only children of the scroller count as arrivals');
  assert.equal(observer.stopped, undefined);
});

for (const [name, event] of [['wheel', () => new WheelEvent('wheel', { bubbles: true })], ['touchstart', () => new Event('touchstart', { bubbles: true })],
  ['pointerdown', () => new PointerEvent('pointerdown', { bubbles: true })], ['keydown', () => new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' })]]) {
  test(`${name} anywhere in the scroller lets go: no more realigning and every listener comes off`, async t => {
    const s = scene(t), live = await listenerLedger(t, s.container);
    followLanding(s.container, s.target);
    assert.deepEqual(live(), ['keydown:false', 'pointerdown:false', 'scroll:false', 'touchstart:false', 'wheel:false']);
    await fire(s.below, event());
    assert.equal(s.observer().stopped, true);
    assert.deepEqual(live(), []);
    await grow(s.observer());
    await arrive(s.container, document.createElement('section'));
    assert.equal(s.scrolled.length, 1);
  });
}

test('the scroller moved by something else lets go; the scroll its own aligning causes does not', async t => {
  const s = scene(t), live = await listenerLedger(t, s.container);
  followLanding(s.container, s.target);
  await fire(s.container, new Event('scroll'));
  await grow(s.observer());
  await fire(s.container, new Event('scroll'));
  assert.equal(s.observer().stopped, undefined, 'scrolls from aligning keep following');
  assert.equal(s.scrolled.length, 2);
  s.container.scrollTop -= 50;
  await fire(s.container, new Event('scroll'));
  assert.equal(s.observer().stopped, true);
  assert.deepEqual(live(), []);
  const left = s.container.scrollTop;
  await grow(s.observer());
  await arrive(s.container, document.createElement('section'));
  assert.equal(s.scrolled.length, 2);
  assert.equal(s.container.scrollTop, left);
});

test('the returned release lets go the same way, for a page that closes or moves on to another landing', async t => {
  const s = scene(t), live = await listenerLedger(t, s.container);
  const release = followLanding(s.container, s.target);
  release();
  assert.equal(s.observer().stopped, true);
  assert.deepEqual(live(), []);
  await grow(s.observer());
  await arrive(s.container, document.createElement('section'));
  assert.equal(s.scrolled.length, 1);
});
