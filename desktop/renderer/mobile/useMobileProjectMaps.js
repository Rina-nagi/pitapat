import { useEffect } from 'react';
import { useBoardReader } from '../src/board/board-read-store.js';

export default function useMobileProjectMaps({ api, ids, active }) {
  const key = ids.join('\u0000');
  const [maps, reader] = useBoardReader(null, [api, key], api);
  useEffect(() => {
    if (!active) return undefined;
    const store = reader.current;
    let timer;
    const load = () => store.read(async ({ signal, readStep, commit }) => {
      const entries = await readStep(() => Promise.all(ids.map(async id => {
        try { return [id, { ok: true, root: await api(`/api/maps/${encodeURIComponent(id)}?root=1`, { signal }) }]; }
        catch { return [id, { ok: false }]; }
      })));
      commit(Object.fromEntries(entries));
    }, { replace: true });
    const start = () => {
      clearInterval(timer);
      if (document.visibilityState === 'hidden') return;
      load();
      timer = setInterval(load, 10000);
    };
    start();
    document.addEventListener('visibilitychange', start);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', start); };
  }, [api, key, active]);
  return maps;
}
