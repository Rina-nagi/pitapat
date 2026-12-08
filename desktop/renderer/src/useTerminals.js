import { useEffect, useState } from 'react';
import { createTerminalStore } from './terminalState.js';

export default function useTerminals(bridge, getDevice) {
  const [store] = useState(() => createTerminalStore(bridge, getDevice));
  const [, update] = useState(0);
  useEffect(() => {
    const unsubscribe = store.subscribe(() => update(value => value + 1));
    store.connect();
    return () => { unsubscribe(); store.dispose(); };
  }, [store]);
  return store;
}
