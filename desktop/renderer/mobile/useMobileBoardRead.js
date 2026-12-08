import { useEffect, useRef, useState } from 'react';
import { createMobileBoardReads } from './mobileBoardReads.js';

export default function useMobileBoardRead({ api, path, kind, active, revision, poll }) {
  const [read, setRead] = useState(null), storeRef = useRef(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const store = createMobileBoardReads();
    storeRef.current = store;
    const unsubscribe = store.subscribe(setRead);
    return () => { storeRef.current = null; unsubscribe(); store.dispose(); };
  }, []);
  useEffect(() => {
    const store = storeRef.current;
    if (!active) return;
    let timer, started = false;
    const load = () => store.read(api, path, kind);
    const start = () => {
      clearInterval(timer);
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') { if (poll) store.select(null); return; }
      if (!poll && started) return;
      store.select(path);
      started = true;
      load();
      if (poll) timer = setInterval(load, 10000);
    };
    start();
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', start);
    return () => {
      store.select(null); clearInterval(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', start);
    };
  }, [api, path, kind, active, revision, retry, poll]);
  return { ...(read?.path === path ? read : { state: 'loading', data: null }), reload: () => setRetry(value => value + 1) };
}
