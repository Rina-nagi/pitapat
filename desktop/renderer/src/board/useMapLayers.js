import { useEffect, useRef, useState } from 'react';
import { createBoardReadStore, useBoardPoll, useBoardReader } from './board-read-store.js';
import { isOfflineError, planOrdersText } from './board-data.js';

const mapPath = (project, query) => `/api/maps/${encodeURIComponent(project)}?${query}`;
const failed = error => (isOfflineError(error) ? { state: 'offline', message: '' } : { state: 'error', message: error.message || '读取失败' });
const listOf = value => (Array.isArray(value) ? value : []);

function useKeyedReads(keys) {
  const stores = useRef(null);
  const [values, setValues] = useState({});
  useEffect(() => {
    const own = new Map();
    stores.current = own;
    setValues({});
    return () => { for (const store of own.values()) store.dispose(); };
  }, keys);
  function read(key, load) {
    const own = stores.current;
    if (!own.has(key)) {
      const store = createBoardReadStore(key, null);
      store.subscribe(value => { if (value) setValues(current => ({ ...current, [key]: value })); });
      own.set(key, store);
    }
    own.get(key).read(load, { replace: true, onError: (error, { commit }) => commit(failed(error)) });
  }
  return [values, read];
}

async function ancestorsOf(api, project, id, signal) {
  const chain = [];
  for (let at = id; ;) {
    const { item } = await api(mapPath(project, `item=${encodeURIComponent(at)}`), { signal });
    if (item?.parent_id == null || item.parent_id === '') return chain;
    chain.unshift(item.parent_id);
    at = item.parent_id;
  }
}

// 只定位一次：之后十秒一轮的刷新、她自己收起展开都不再被拉回去；带着 kept 退回来重挂的，也不再展开、不再滚。
function useLocatedItem(api, project, focus, kept, reveal) {
  const want = focus == null || focus === '' ? null : `${project}\u0000${focus}`;
  const [located, setLocated] = useState(kept?.located ?? null);
  const target = useRef(null), scrolled = useRef(kept?.located ?? null);
  useEffect(() => {
    if (!want || located === want) return undefined;
    const abort = new AbortController();
    ancestorsOf(api, project, focus, abort.signal).then(chain => {
      if (abort.signal.aborted) return;
      reveal(chain);
      setLocated(want);
    }, () => {});
    return () => abort.abort();
  }, [api, want]);
  useEffect(() => {
    if (!located || scrolled.current === located || !target.current) return;
    scrolled.current = located;
    if (kept) kept.located = located;
    target.current.scrollIntoView({ block: 'center' });
  });
  return { id: want && located === want ? String(focus) : null, target };
}

// 地图一层一层读：根和展开着、看得见的那几层随十秒刷新重读，展开项下的线再各读一次计划。
export default function useMapLayers(api, project, focus, kept) {
  const keys = [api, project];
  const [layers, readLayer] = useKeyedReads(keys);
  const [plans, readPlan] = useKeyedReads(keys);
  const [root, rootReader] = useBoardReader({ state: 'loading', message: '', items: null }, keys);
  const [view, setView] = useState('map'), [open, setOpenState] = useState(() => kept?.open || {});
  const openRef = useRef(kept?.open || {}), viewRef = useRef('map'), rootItems = useRef(null), parents = useRef(new Map());
  const setOpen = next => { openRef.current = next; if (kept) kept.open = next; setOpenState(next); };
  const shown = id => {
    if (viewRef.current !== 'map' || !rootItems.current) return false;
    for (let at = id; at != null; at = parents.current.get(at)) if (!openRef.current[at]) return false;
    return true;
  };

  function readPlans(threads) {
    for (const { name } of threads) readPlan(name, async ({ signal, readStep, commit }) => {
      const payload = await readStep(() => api(`/api/threads/${encodeURIComponent(name)}?part=plan`, { signal }));
      commit({ state: 'ok', text: planOrdersText(payload?.plan) });
    });
  }

  // 迟回的那一层到的时候，祖先可能已经收起、页签可能已经换了、根可能已经读不到了：再问一次看不看得见，看不见就不往下读。
  function refreshOpen(items) {
    const walk = nodes => listOf(nodes).filter(item => shown(item.id)).forEach(item => {
      readLayer(item.id, async ({ signal, readStep, commit }) => {
        const payload = await readStep(() => api(mapPath(project, `parent=${encodeURIComponent(item.id)}`), { signal }));
        const layer = { state: 'ok', message: '', threads: listOf(payload?.threads), items: listOf(payload?.items) };
        for (const child of layer.items) parents.current.set(child.id, item.id);
        commit(layer);
        if (!shown(item.id)) return;
        readPlans(layer.threads);
        walk(layer.items);
      });
    });
    walk(items);
  }

  useBoardPoll(rootReader, keys, store => store.read(async ({ signal, readStep, commit }) => {
    try {
      const payload = await readStep(() => api(mapPath(project, 'parent='), { signal }));
      const items = listOf(payload?.items);
      rootItems.current = items;
      commit({ state: 'ok', message: '', items });
      refreshOpen(items);
    } catch (error) { rootItems.current = null; commit({ ...failed(error), items: null }); }
  }, { replace: true }), 10000);

  useEffect(() => {
    viewRef.current = 'map';
    rootItems.current = null;
    parents.current = new Map();
    setView('map');
    setOpen(kept?.open || {});
  }, [project]);

  const located = useLocatedItem(api, project, focus, kept, chain => {
    setOpen({ ...openRef.current, ...Object.fromEntries(chain.map(id => [id, true])) });
    refreshOpen(rootItems.current);
  });

  return {
    root, layers, plans, view, open, located,
    chooseView(next) {
      viewRef.current = next;
      setView(next);
      if (next === 'map') refreshOpen(rootItems.current);
    },
    toggle(item) {
      const next = !openRef.current[item.id];
      setOpen({ ...openRef.current, [item.id]: next });
      // 重新打开祖先时，之前展开过的后代也重新可见，要连它们一起重读。
      if (next) refreshOpen([item]);
    },
  };
}
