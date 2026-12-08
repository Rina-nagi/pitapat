import { createRetainedSelection } from './retainedSelection.js';

export const LOG_PAGE_SIZE = 200;
export const LOG_ROW_LIMIT = 2000;
export const LOG_POLL_MS = 2000;
export const LOG_SEARCH_MS = 350;

export function logRoute(filters, cursor, limit) {
  const query = new URLSearchParams({ limit: String(limit) });
  if (filters.who === 'server') query.set('server', '1');
  else if (filters.who) query.set('agent', filters.who.slice(6));
  if (filters.errors) query.set('level', 'warn');
  if (filters.q) query.set('q', filters.q);
  if (cursor) query.set(cursor.kind, String(cursor.seq));
  return `/api/logs?${query}`;
}

export function createLogStore(client, { schedule = setTimeout, cancel = clearTimeout, limit = LOG_PAGE_SIZE, cap = LOG_ROW_LIMIT, interval = LOG_POLL_MS, debounce = LOG_SEARCH_MS } = {}) {
  let enabled = false, revision, pollTimer, searchTimer;
  const store = createRetainedSelection({
    revision: () => client.revision(), serial: true, cacheLimit: 8,
    initial: { filters: { who: '', errors: false, q: '' }, error: '', needsInitial: true },
    project: state => ({ ...state, entries: state.data?.entries ?? [], atStart: state.data?.atStart ?? false, loading: state.readingSelection !== null }),
  });
  const selectedData = state => state.dataSelection === state.selection ? state.data : null;
  const poll = () => {
    if (!enabled) return;
    pollTimer = schedule(poll, interval);
    const state = store.snapshot();
    if (!state.loading) read(state.needsInitial ? 'initial' : 'after');
  };
  function read(kind) {
    const state = store.snapshot(), selected = selectedData(state);
    if (!enabled || searchTimer !== undefined || (kind === 'before' && (!selected?.entries.length || selected.atStart))) return;
    const cursor = kind === 'after' ? { kind, seq: selected.after } : kind === 'before' ? { kind, seq: selected.entries[0].seq } : null;
    return store.run(kind, async ({ signal, readStep, commit }) => {
      const data = await readStep(() => client.api(logRoute(state.filters, cursor, limit), { cache: 'no-store', signal }));
      const page = data.entries;
      const merged = new Map((kind === 'initial' ? [] : selected.entries).map(entry => [entry.seq, entry]));
      for (const entry of page) merged.set(entry.seq, entry);
      const all = [...merged.values()].sort((a, b) => a.seq - b.seq);
      const entries = kind === 'before' ? all.slice(0, cap) : all.slice(-cap);
      let after = selected?.after ?? 0;
      if (kind === 'before' && all.length > entries.length) after = entries.at(-1).seq;
      else if (kind !== 'before') after = kind === 'after' && page.length === limit ? page.at(-1).seq : data.newest ?? after;
      const atStart = kind === 'after' ? selected.atStart && entries[0]?.seq === selected.entries[0]?.seq : page.length < limit || !entries.length || entries[0].seq <= data.oldest;
      commit({ entries, after, atStart, filters: state.filters }, { error: '', needsInitial: false });
    }, { onError: (error, { publish }) => publish({ error: error.status === 400 ? error.message : '日志暂时没读到，稍后会再试。' }) });
  }
  function select(filters, { reset = false, wait = false } = {}) {
    cancel(searchTimer); searchTimer = undefined;
    store.select(logRoute(filters, null, limit), { reset, waiting: enabled, patch: { filters, revision, error: '', needsInitial: true } });
    if (!enabled) return;
    if (wait) searchTimer = schedule(() => { searchTimer = undefined; read('initial'); }, debounce);
    else read('initial');
  }
  return {
    snapshot: store.snapshot, subscribe: store.subscribe,
    setContext(value, nextRevision) {
      if (enabled === value && revision === nextRevision) return;
      if (enabled !== value) {
        if (value) pollTimer = schedule(poll, interval);
        else cancel(pollTimer);
      }
      enabled = value; revision = nextRevision;
      select(store.snapshot().filters, { reset: true });
    },
    setFilters(patch) {
      const previous = store.snapshot().filters, filters = { ...previous, ...patch };
      if (Object.keys(filters).some(key => filters[key] !== previous[key])) select(filters, { wait: Object.hasOwn(patch, 'q') });
    },
    older() { if (!store.snapshot().loading) read('before'); },
    dispose() { enabled = false; cancel(pollTimer); cancel(searchTimer); store.dispose(); },
  };
}
