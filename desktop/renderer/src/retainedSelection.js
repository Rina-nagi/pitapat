export function createRetainedSelection({ revision, initial, project, cacheLimit = Infinity, serial = false }) {
  let state = { ...initial, selection: null, dataSelection: null, readingSelection: null, readKind: null, data: null };
  let flight, queued, scopeRevision, disposed = false;
  const cache = new Map(), listeners = new Set(), expired = Symbol();
  const snapshot = () => project(state);
  function update(patch) {
    if (disposed) return;
    state = { ...state, ...patch };
    if (listeners.size) {
      const next = snapshot();
      listeners.forEach(fn => fn(next));
    }
  }
  function invalidate() {
    queued = null;
    const previous = flight;
    if (!serial) flight = null;
    previous?.abort();
  }
  function select(selection, { reset = false, waiting = false, patch } = {}) {
    if (disposed) return;
    invalidate(); scopeRevision = revision();
    if (reset) cache.clear();
    const hit = cache.has(selection);
    const data = hit ? cache.get(selection) : reset ? null : state.data;
    update({ ...patch, selection, data, dataSelection: hit ? selection : reset ? null : state.dataSelection, readingSelection: waiting ? selection : null, readKind: null });
  }
  async function run(kind, read, { replace = false, onError, onSettled } = {}) {
    if (disposed || scopeRevision !== revision()) return;
    if (flight) {
      if (serial && flight.signal.aborted) queued = () => run(kind, read, { onError, onSettled });
      if (serial || !replace) return;
      invalidate();
    }
    const controller = new AbortController(), { signal } = controller, { selection } = state;
    const current = () => flight === controller && !signal.aborted && scopeRevision === revision();
    const readStep = async request => {
      if (!current()) throw expired;
      const value = await request();
      if (!current()) throw expired;
      return value;
    };
    const publish = patch => { if (current()) update(patch); };
    const commit = (data, patch) => {
      if (!current()) return;
      cache.delete(selection); cache.set(selection, data);
      if (cache.size > cacheLimit) cache.delete(cache.keys().next().value);
      update({ ...patch, data, dataSelection: selection });
    };
    flight = controller;
    update({ readingSelection: selection, readKind: kind });
    try { if (current()) await read({ signal, readStep, publish, commit }); }
    catch (error) { if (error !== expired && current()) onError?.(error, { publish, commit }); }
    finally {
      if (flight === controller) {
        const completed = current();
        flight = null;
        const next = queued; queued = null;
        if (completed) {
          update({ readingSelection: null, readKind: null });
          onSettled?.();
        }
        next?.();
      }
    }
  }
  return {
    snapshot, update, select, run,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    dispose() { disposed = true; listeners.clear(); invalidate(); cache.clear(); state = { ...initial, selection: null, dataSelection: null, readingSelection: null, readKind: null, data: null }; },
  };
}
