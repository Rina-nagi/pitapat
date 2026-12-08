import { createRetainedSelection } from './retainedSelection.js';
import { mergeHits, mergedTotal } from './chatSearchMerge.js';

export const SEARCH_PAGE = 20;

export function searchRoute(query, scope, before) {
  const params = new URLSearchParams({ q: query });
  if (scope?.window) params.set('window', scope.window);
  if (scope?.group) params.set('group', '1');
  if (scope?.meeting) params.set('meeting', scope.meeting);
  if (before != null) params.set('before', before);
  return `/api/messages/search?${params}`;
}

const failureOf = error => error.status === 404 ? 'outdated' : error.status === 503 ? 'unavailable' : 'failed';

const laneOf = (device, patch) => ({ deviceId: device.id, name: device.name, status: 'ok', hits: [], before: null, more: false, total: null, indexing: false, pageFailed: false, ...patch });

export function createChatSearch({ devices, clientOf, scope = null }) {
  const targets = () => devices().filter(device => device.enabled !== false);
  const store = createRetainedSelection({ revision: () => 0, cacheLimit: 1,
    initial: { text: '', query: '', only: null, shown: SEARCH_PAGE },
    project: ({ text, query, only, shown, selection, data, dataSelection, readingSelection, readKind }) => {
      const ready = !!data && dataSelection === selection, lanes = ready ? data.lanes : [];
      return { text, query, only, shown, lanes, reading: readingSelection !== null && readKind !== 'more', loadingMore: readKind === 'more',
        ready, total: mergedTotal(lanes, only), ...mergeHits(lanes, { only, limit: shown }) };
    },
  });
  let current = store.snapshot();
  store.subscribe(next => { current = next; });
  const selectionOf = query => JSON.stringify([query, scope, targets().map(device => [device.id, device.state, clientOf(device.id)?.revision() ?? null])]);

  async function readLane(device, query, lane, signal) {
    if (device.state !== 'ready') return lane ? { ...lane, pageFailed: true } : laneOf(device, { status: 'offline' });
    try {
      const page = await clientOf(device.id).api(searchRoute(query, scope, lane?.before ?? null), { signal });
      const hits = Array.isArray(page?.hits) ? page.hits : [];
      return laneOf(device, { hits: [...(lane?.hits ?? []), ...hits], before: hits.at(-1)?.cursor ?? lane?.before ?? null, more: page?.more === true && hits.length > 0,
        total: lane ? lane.total : Number.isInteger(page?.total) ? page.total : null, indexing: page?.indexing === true });
    } catch (error) {
      return lane ? { ...lane, pageFailed: true } : laneOf(device, { status: failureOf(error) });
    }
  }

  function readFirst() {
    const query = store.snapshot().query;
    return store.run('first', async ({ signal, readStep, commit }) => {
      const lanes = await readStep(() => Promise.all(targets().map(device => readLane(device, query, null, signal))));
      commit({ lanes });
    });
  }

  let selected = null;
  function search(text) {
    const query = text.trim().slice(0, 100);
    const selection = query ? selectionOf(query) : null;
    if (selection === selected) return store.update({ text });
    selected = selection;
    const previous = store.snapshot();
    store.select(selection, { reset: true, patch: { text, query, shown: SEARCH_PAGE, only: previous.query === query ? previous.only : null } });
    if (query && !store.snapshot().ready) return readFirst();
  }

  return {
    snapshot: () => current,
    subscribe: store.subscribe,
    dispose: store.dispose,
    search,
    devicesChanged() {
      return search(store.snapshot().text);
    },
    only(deviceId) {
      const patch = { only: deviceId, shown: SEARCH_PAGE };
      if (store.snapshot().ready) store.select(selected, { patch });
      else store.update(patch);
    },
    more() {
      const { query, only, shown, end, ready, loadingMore } = store.snapshot();
      if (!ready || end || loadingMore) return;
      const target = shown + SEARCH_PAGE;
      return store.run('more', async ({ signal, readStep, commit }) => {
        let lanes = store.snapshot().lanes, need = mergeHits(lanes, { only, limit: target }).waiting, failed = false;
        while (need.length && !failed) {
          const asked = need;
          lanes = await readStep(() => Promise.all(lanes.map(lane => asked.includes(lane.deviceId)
            ? readLane(targets().find(device => device.id === lane.deviceId) ?? { id: lane.deviceId, name: lane.name, state: 'gone' }, query, { ...lane, pageFailed: false }, signal)
            : lane)));
          failed = lanes.some(lane => asked.includes(lane.deviceId) && lane.pageFailed);
          need = mergeHits(lanes, { only, limit: target }).waiting;
        }
        commit({ lanes }, !failed && store.snapshot().only === only ? { shown: target } : {});
      });
    },
    retry(deviceId) {
      const { query, lanes, ready } = store.snapshot();
      const device = targets().find(item => item.id === deviceId);
      if (!ready || !device) return;
      return store.run('retry', async ({ signal, readStep, commit }) => {
        const lane = await readStep(() => readLane(device, query, null, signal));
        commit({ lanes: lanes.map(item => item.deviceId === deviceId ? lane : item) });
      }, { replace: true });
    },
  };
}
