'use strict';

// 止血 2026-12-05 到期 2027-01-04 批 主 agent 真因未修：node:test 的 MockTimers.reset() 清队列时不清计时器身上的 priorityQueuePosition（nodejs/node#67593，修法 #67621 未合）→ thread「壳子 · 测试偶发红」
// 假钟 reset 以后，它发过的计时器（回调式、timers/promises、scheduler.wait 都算）再被 clear，会按旧位置删掉这只假钟重开以后、或下一只假钟队列里的一个；
// 队列空着时还会把个数减成 -1，之后登记的计时器 tick 都看不见。照 #67621：reset 时把这只假钟还排着的计时器的位置清掉，旧计时器再被 clear 就什么都不做。
// 假钟不给看自己的队列，位置是队列直接写在计时器身上的：在计时器的类上接住位置的读写，按「哪只假钟的入口建的」记账。
const { mock } = require('node:test');
const nodeTimers = require('node:timers');
const timersPromises = require('node:timers/promises');

const MockTimers = Object.getPrototypeOf(mock.timers).constructor;

const probe = new MockTimers();
probe.enable({ apis: ['setTimeout'] });
const MockTimerPrototype = Object.getPrototypeOf(globalThis.setTimeout(() => {}, 0));
probe.reset();

const positions = new WeakMap();
const owners = new WeakMap();
const queued = new WeakMap();
const enabled = new WeakSet();
let creatingClock;

Object.defineProperty(MockTimerPrototype, 'priorityQueuePosition', {
  configurable: true,
  get() {
    return positions.get(this);
  },
  set(position) {
    positions.set(this, position);
    if (!owners.has(this) && creatingClock) owners.set(this, creatingClock);
    const timers = queued.get(owners.get(this));
    if (!timers) return;
    if (position === undefined) timers.delete(this);
    else timers.add(this);
  },
});

function creatingAs(clock, run) {
  const outer = creatingClock;
  creatingClock = clock;
  try {
    return run();
  } finally {
    creatingClock = outer;
  }
}

// timers/promises 的 setInterval 是异步生成器，计时器到第一次 next() 才建。
const entries = [
  [globalThis, 'setTimeout'], [globalThis, 'setInterval'], [globalThis, 'setImmediate'],
  [nodeTimers, 'setTimeout'], [nodeTimers, 'setInterval'], [nodeTimers, 'setImmediate'],
  [timersPromises, 'setTimeout'], [timersPromises, 'setImmediate'], [timersPromises, 'setInterval', true],
  [timersPromises.scheduler, 'wait'],
];

function asCreatedBy(clock, create, createsOnFirstNext) {
  return function (...args) {
    const made = creatingAs(clock, () => create.apply(this, args));
    if (createsOnFirstNext) {
      const next = made.next;
      made.next = (...nextArgs) => creatingAs(clock, () => next.apply(made, nextArgs));
    }
    return made;
  };
}

const enable = MockTimers.prototype.enable;
MockTimers.prototype.enable = function (...args) {
  const before = entries.map(([holder, name]) => holder[name]);
  const result = enable.apply(this, args);
  enabled.add(this);
  if (!queued.has(this)) queued.set(this, new Set());
  entries.forEach(([holder, name, createsOnFirstNext], index) => {
    if (holder[name] !== before[index]) holder[name] = asCreatedBy(this, holder[name], createsOnFirstNext);
  });
  return result;
};

const reset = MockTimers.prototype.reset;
MockTimers.prototype.reset = function (...args) {
  const wasEnabled = enabled.delete(this);
  const result = reset.apply(this, args);
  if (wasEnabled) {
    for (const timer of queued.get(this)) timer.priorityQueuePosition = undefined;
  }
  return result;
};
