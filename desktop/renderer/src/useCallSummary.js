import { useSyncExternalStore } from 'react';
import { createRetainedSelection } from './retainedSelection.js';

const summaries = new WeakMap();
const nothing = () => null;
const idle = () => () => {};

function summaryOf(bridge) {
  if (summaries.has(bridge)) return summaries.get(bridge);
  const store = createRetainedSelection({ revision: () => bridge, initial: {}, project: state => state.data ?? null, cacheLimit: 0 });
  store.select(bridge);
  bridge.onCallState(next => {
    store.select(bridge);
    store.update({ data: next ?? null });
  });
  store.run('call', async ({ readStep, commit }) => {
    const reply = await readStep(() => bridge.getCall());
    if (reply?.ok) commit(reply.value ?? null);
  });
  const summary = Object.freeze({
    get: store.snapshot,
    subscribe: listener => store.subscribe(() => listener()),
  });
  summaries.set(bridge, summary);
  return summary;
}

export default function useCallSummary(bridge) {
  const summary = typeof bridge?.getCall === 'function' && typeof bridge.onCallState === 'function' ? summaryOf(bridge) : null;
  return useSyncExternalStore(summary ? summary.subscribe : idle, summary ? summary.get : nothing);
}
