import { useEffect, useState, useSyncExternalStore } from 'react';
import { createRetainedSelection } from './retainedSelection.js';

export const AROUND_LIMIT = 25;

export function historyRoute(channel) {
  if (channel.kind === 'group') return '/api/group/history';
  if (channel.kind === 'meeting') return `/api/meetings/${encodeURIComponent(channel.id)}/history`;
  return `/api/agent/${encodeURIComponent(channel.id)}/history`;
}

const failureOf = error => error.status === 404 && error.message === 'message_not_found' ? 'gone'
  : error.status === 409 && error.message === 'around_unsupported' ? 'unsupported' : 'failed';

const joinRows = (front, back) => {
  const seen = new Set(back.map(row => row.id));
  const kept = front.filter(row => !seen.has(row.id));
  return [...kept, ...back];
};

export function createAroundSegment({ client, limit = AROUND_LIMIT }) {
  const store = createRetainedSelection({ revision: () => client.revision(), cacheLimit: 1,
    initial: { channel: null, target: null, failure: null, edgeFailed: null },
    project: ({ channel, target, failure, edgeFailed, data, readingSelection, readKind }) => ({
      channel, target, failure, edgeFailed, rows: data?.rows ?? [], older: data?.older ?? null, newer: data?.newer ?? null,
      ready: !!data, opening: readingSelection !== null && readKind !== 'older' && readKind !== 'newer',
      readingOlder: readKind === 'older', readingNewer: readKind === 'newer',
    }),
  });
  let current = store.snapshot();
  store.subscribe(next => { current = next; });
  const route = query => `${historyRoute(store.snapshot().channel)}?${new URLSearchParams(query)}`;
  const edge = (kind, query, place) => {
    const data = store.snapshot();
    if (!data.ready || data.failure || !data[kind] || data.readingOlder || data.readingNewer) return;
    return store.run(kind, async ({ signal, readStep, commit }) => {
      const page = await readStep(() => client.api(route({ limit: String(limit), [query]: data[kind] }), { signal }));
      const current = store.snapshot();
      const rows = Array.isArray(page?.messages) ? page.messages : [];
      commit({ rows: place(current.rows, rows), older: kind === 'older' ? page?.older ?? null : current.older, newer: kind === 'newer' ? page?.newer ?? null : current.newer },
        { edgeFailed: null });
    }, { onError(error, { publish }) { publish({ edgeFailed: kind }); } });
  };
  return {
    snapshot: () => current,
    subscribe: store.subscribe,
    dispose: store.dispose,
    open(channel, target, version = 0) {
      store.select(JSON.stringify([channel, target, version]), { reset: true, waiting: true, patch: { channel, target, failure: null, edgeFailed: null } });
      return store.run('around', async ({ signal, readStep, commit }) => {
        const page = await readStep(() => client.api(route({ around: String(target), limit: String(limit) }), { signal }));
        commit({ rows: Array.isArray(page?.messages) ? page.messages : [], older: page?.older ?? null, newer: page?.newer ?? null });
      }, { onError(error, { publish }) { publish({ failure: failureOf(error) }); } });
    },
    close() {
      store.select(null, { reset: true, patch: { channel: null, target: null, failure: null, edgeFailed: null } });
    },
    older: () => edge('older', 'before', (rows, page) => joinRows(page, rows)),
    newer: () => edge('newer', 'after', (rows, page) => joinRows(rows, page)),
  };
}

export function useAroundSegment(client, channel, target, version) {
  const [segment] = useState(() => createAroundSegment({ client }));
  const state = useSyncExternalStore(segment.subscribe, segment.snapshot);
  useEffect(() => segment.dispose, [segment]);
  useEffect(() => { if (target != null) segment.open(channel, target, version); }, [channel.kind, channel.id, target, version]);
  return { ...state, older: segment.older, newer: segment.newer, retry: () => segment.open(channel, target, `${version}:retry`) };
}
