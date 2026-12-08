import { clockSample } from './deviceClock.js';
import { createRetainedSelection } from './retainedSelection.js';

export function createHealthMonitor(client, { now = () => performance.now(), schedule = setTimeout, cancel = clearTimeout, interval = 5000 } = {}) {
  const empty = () => ({ device: client.device(), revision: client.revision(), health: null, clock: null, error: '' });
  const store = createRetainedSelection({ revision: () => client.revision(), serial: true, initial: { view: empty() }, project: state => state.view });
  let active = false, timer, unsubscribe;
  const stopTimer = () => { cancel(timer); timer = undefined; };
  const updateView = patch => ({ view: { ...store.snapshot(), ...patch } });
  function read() {
    if (!active || store.snapshot().device?.state !== 'ready') return;
    stopTimer();
    return store.run('health', async ({ signal, readStep, commit }) => {
      const health = await readStep(() => client.health({ signal }));
      commit(health, updateView({ health, clock: clockSample(health, now()), error: '' }));
    }, {
      onError: (_, { publish }) => publish(updateView({ error: '暂时读不到后台状态，稍后会再试。' })),
      onSettled: () => { timer = schedule(read, interval); },
    });
  }
  function reset() {
    stopTimer();
    store.select(client.revision(), { reset: true, patch: { view: empty() } });
    read();
  }
  return {
    snapshot: store.snapshot,
    subscribe(fn) {
      let previous = store.snapshot();
      return store.subscribe(next => { if (next !== previous) { previous = next; fn(next); } });
    },
    start() { unsubscribe = client.subscribe(reset); },
    setActive(value) { if (value !== active) { active = value; reset(); } },
    dispose() { active = false; stopTimer(); unsubscribe?.(); store.dispose(); },
  };
}
