import { useEffect, useRef, useState } from 'react';
import { useSubmit } from './useSubmit.js';
import { createBrainFavoritesStore, emptyFavorites, favoriteKey } from './brainFavoritesStore.js';

export default function useBrainFavorites({ client, windowId, enabled, open, onSwitched, onBusy }) {
  const [snapshot, setSnapshot] = useState(emptyFavorites), reader = useRef(null), busyListener = useRef(onBusy);
  const { pending, run } = useSubmit();
  const revision = client?.revision();
  busyListener.current = onBusy;
  useEffect(() => {
    setSnapshot(emptyFavorites);
    if (!enabled) return;
    const store = createBrainFavoritesStore(client, windowId); reader.current = store;
    const unsubscribe = store.subscribe(setSnapshot);
    return () => { unsubscribe(); store.dispose(); reader.current = null; };
  }, [client, windowId, revision, enabled]);
  useEffect(() => { if (enabled && open) void reader.current.read(); }, [client, windowId, revision, enabled, open]);
  useEffect(() => { if (!enabled) return; busyListener.current(pending); return () => busyListener.current(false); }, [enabled, pending]);
  const add = brain => {
    if (!snapshot.table || snapshot.table.favorites.some(row => favoriteKey(row.brain) === favoriteKey(brain))) return;
    return run(() => reader.current.add(brain));
  };
  const remove = id => run(() => reader.current.remove(id));
  const switchTo = (brain, carry) => run(() => reader.current.switchTo(brain, carry, onSwitched));
  return { ...snapshot, pending, read: () => reader.current.read(), add, remove, switchTo, clearError: () => reader.current.clearError() };
}
