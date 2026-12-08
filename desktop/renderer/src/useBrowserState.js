import { useEffect, useState } from 'react';
import { createBrowserStateReader } from './browserStateReader.js';

const EMPTY = { url: '', title: '', canGoBack: false, loading: false };

export default function useBrowserState(bridge, hostWindow) {
  const [state, setState] = useState(EMPTY), [error, setError] = useState('');
  useEffect(() => {
    if (typeof bridge?.getBrowserState !== 'function' || typeof bridge.onBrowserState !== 'function') return undefined;
    const reader = createBrowserStateReader(hostWindow ?? bridge, () => bridge.getBrowserState(), value => { setError(''); setState(value); }, reason => setError(reason.message));
    const unsubscribe = bridge.onBrowserState(reader.receive);
    void reader.start();
    return () => { reader.dispose(); unsubscribe(); };
  }, [bridge, hostWindow]);
  return { state, error };
}
