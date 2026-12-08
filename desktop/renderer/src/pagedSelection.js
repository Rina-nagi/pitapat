import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRetainedSelection } from './retainedSelection.js';

export function createPagedSelection(readPage, { rowsOf, keyOf }) {
  const store = createRetainedSelection({ revision: () => 0, cacheLimit: 1, initial: { error: null },
    project: ({ data, readingSelection, error }) => ({ data, loading: readingSelection !== null, error }),
  });
  store.select('pages', { waiting: true });
  let reconcile;
  const load = (cursor, replace = false) => store.run('page', async ({ signal, readStep, commit }) => {
    reconcile = [];
    const page = await readStep(() => readPage(cursor, signal));
    const current = store.snapshot().data;
    const rows = new Map((cursor === null ? [] : current.rows).map(row => [keyOf(row), row]));
    for (const row of rowsOf(page)) if (!rows.has(keyOf(row))) rows.set(keyOf(row), row);
    const data = reconcile.reduce((data, edit) => edit(data, current), { page, rows: [...rows.values()] });
    commit(data, { error: null });
  }, { replace, onError(error, { publish }) { publish({ error }); }, onSettled() { reconcile = null; } });
  return {
    snapshot: store.snapshot,
    subscribe: store.subscribe,
    dispose: store.dispose,
    start: () => load(null, true),
    edit(update, onLatePage) {
      const { data } = store.snapshot();
      if (!data) return;
      store.update({ data: update(data) });
      if (onLatePage) reconcile?.push(onLatePage);
    },
    more() {
      const { data, loading } = store.snapshot();
      if (loading || (data && data.page.nextCursor == null)) return;
      return load(data ? data.page.nextCursor : null);
    },
  };
}

export function usePagedSelection(readPage, rowsOf, keyOf, enabled = true) {
  const selection = useMemo(() => ({ readPage, rowsOf, keyOf, enabled }), [readPage, rowsOf, keyOf, enabled]);
  const [state, setState] = useState(null);
  const readerRef = useRef(null);
  useEffect(() => {
    if (!selection.enabled) return;
    const reader = createPagedSelection(selection.readPage, selection);
    readerRef.current = { selection, reader };
    const unsubscribe = reader.subscribe(next => setState({ selection, ...next }));
    void reader.start();
    return () => { unsubscribe(); reader.dispose(); readerRef.current = null; };
  }, [selection]);
  const more = useCallback(() => {
    if (readerRef.current?.selection === selection) return readerRef.current.reader.more();
  }, [selection]);
  const edit = useCallback((update, onLatePage) => {
    if (readerRef.current?.selection === selection) readerRef.current.reader.edit(update, onLatePage);
  }, [selection]);
  const reload = useCallback(() => {
    if (readerRef.current?.selection === selection) return readerRef.current.reader.start();
  }, [selection]);
  const matching = state?.selection === selection ? state : { loading: enabled, data: null, error: null };
  return { ...matching, more, edit, reload };
}

const sessionRows = page => page.sessions;
const sessionKey = row => row.localSessionId || row.sessionId;

export function useSessionPages(api, windowId, search, enabled = true) {
  const read = useCallback((cursor, signal) => {
    const query = [search?.text ? `q=${encodeURIComponent(search.text)}` : '', cursor !== null ? `cursor=${encodeURIComponent(cursor)}` : ''].filter(Boolean).join('&');
    return api(`/api/agents/${encodeURIComponent(windowId)}/sessions${query ? `?${query}` : ''}`, { signal });
  }, [api, windowId, search]);
  return usePagedSelection(read, sessionRows, sessionKey, enabled);
}
