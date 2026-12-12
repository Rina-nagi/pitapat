import { useBoardPoll, useBoardReader } from './board-read-store.js';

export const threadKey = row => row.name;
export const watchKey = row => row.id;

export function mergeRows(keyOf, ...groups) {
  const seen = new Set(), rows = [];
  for (const group of groups) for (const row of group) {
    const key = keyOf(row);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
  }
  return rows;
}

function listPage(field) {
  return payload => {
    if (!Array.isArray(payload?.[field])) throw new Error('列表回话格式不对');
    return { rows: payload[field], nextCursor: payload.nextCursor ?? null };
  };
}

export const threadPage = listPage('threads');
export const watchPage = listPage('watches');

export const pagePath = (path, cursor) => (cursor ? `${path}&cursor=${encodeURIComponent(cursor)}` : path);

const noTail = { rows: [], cursors: {}, loading: false, error: null };

// A poll replaces only the heads (each list's first page). The tail keeps every row that was on
// screen when 「再看」 was pressed, so a row pushed off the first page by a newer one does not
// vanish. A cursor is bound to the filter it was read under, so only a change of filter (paths)
// starts the tail over; a head that failed to read this round does not.
export function usePageTail(api, paths, heads, { pageOf, keyOf }) {
  const [tail, reader] = useBoardReader(noTail, [api, paths.join('\u0000')]);
  const cursorOf = head => (Object.hasOwn(tail.cursors, head.path) ? tail.cursors[head.path] : head.nextCursor);
  const next = heads.find(head => cursorOf(head) != null);
  const rows = mergeRows(keyOf, ...heads.map(head => head.rows), tail.rows);
  function more() {
    if (!next || tail.loading) return;
    const store = reader.current, cursor = cursorOf(next), onScreen = rows;
    store.read(async ({ signal, readStep, patch, snapshot }) => {
      patch({ loading: true, error: null });
      const page = pageOf(await readStep(() => api(pagePath(next.path, cursor), { signal })));
      const shown = snapshot();
      patch({ rows: mergeRows(keyOf, onScreen, shown.rows, page.rows), cursors: { ...shown.cursors, [next.path]: page.nextCursor }, loading: false });
    }, { onError: (error, { commit }) => commit({ ...store.snapshot(), loading: false, error }) });
  }
  return {
    rows,
    nextCursor: next ? cursorOf(next) : null,
    moreLoading: tail.loading,
    moreError: tail.error,
    more,
    cancelPending: () => reader.current.read(({ patch }) => patch({ loading: false }), { replace: true }),
  };
}

export function usePolledPages(api, paths, { pageOf = threadPage, keyOf = threadKey, enabled = true } = {}) {
  const keys = [api, paths.join('\u0000')];
  const [head, reader] = useBoardReader({ heads: null, error: null }, keys);
  const pages = usePageTail(api, paths, head.heads || [], { pageOf, keyOf });
  useBoardPoll(reader, keys, store => store.read(async ({ signal, readStep, patch }) => {
    try {
      const heads = await Promise.all(paths.map(async path => ({ path, ...pageOf(await readStep(() => api(path, { signal }))) })));
      if (signal.aborted) return;
      pages.cancelPending();
      patch({ heads, error: null });
    } catch (error) { patch({ error }); }
  }, { replace: true }), 10000, enabled);
  return { ...pages, loaded: !!head.heads, error: head.error };
}
