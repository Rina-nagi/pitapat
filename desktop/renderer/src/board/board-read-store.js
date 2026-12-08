import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRetainedSelection } from '../retainedSelection.js';

export function createBoardReadStore(selection, initial) {
  const store = createRetainedSelection({ revision: () => selection, initial: {}, project: state => state.data ?? initial, cacheLimit: 1 });
  store.select(selection);
  const read = (load, options) => store.run('read', controls => load({
    ...controls,
    snapshot: store.snapshot,
    patch: changes => controls.commit({ ...store.snapshot(), ...changes }),
  }), options);
  return { ...store, read };
}

export function useBoardReader(initial, keys, owner) {
  const reader = useRef(null), [entry, setEntry] = useState(null);
  const scoped = entry && keys.every((key, index) => Object.is(key, entry.keys[index]));
  const retained = owner !== undefined && entry?.owner === owner;
  const value = scoped || retained ? entry.value : initial;
  useLayoutEffect(() => {
    const store = createBoardReadStore(keys, value);
    reader.current = store;
    if (entry && !scoped && !retained) setEntry(null);
    let previous = value;
    const unsubscribe = store.subscribe(next => {
      if (Object.is(previous, next)) return;
      previous = next;
      setEntry({ keys, owner, value: next });
    });
    return () => { reader.current = null; unsubscribe(); store.dispose(); };
  }, keys);
  return [value, reader, scoped];
}

export function useBoardRead(initial, keys, load) {
  const [value, reader] = useBoardReader(initial, keys);
  useEffect(() => { reader.current.read(load); }, keys);
  return value;
}

export function readBoardRecipients(api, enabled) {
  return async ({ signal, readStep, commit }) => {
    if (!enabled) return;
    try {
      const payload = await readStep(() => api('/api/asks/recipients', { signal }));
      commit({ state: 'ok', list: Array.isArray(payload?.recipients) ? payload.recipients : [] });
    } catch { commit({ state: 'failed', list: [] }); }
  };
}

export const pendingRecipients = { state: 'loading', list: [] };

export function useBoardPoll(reader, keys, refresh, interval, enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    const store = reader.current;
    const tick = () => refresh(store);
    tick();
    const timer = setInterval(tick, interval);
    return () => { clearInterval(timer); store.select(keys); };
  }, [...keys, enabled]);
}
