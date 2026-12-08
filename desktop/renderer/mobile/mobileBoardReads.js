import { isOfflineError } from '../src/board/board-data.js';
import { createRetainedSelection } from '../src/retainedSelection.js';

function boardData(payload, path, kind) {
  const field = { asks: 'asks', recipients: 'recipients', counts: 'counts', page: 'threads' }[kind];
  const data = field ? payload?.[field] : payload;
  const valid = kind === 'order' ? data?.id === decodeURIComponent(path.split('/')[3].split('?')[0]) : kind === 'thread' ? data?.name === decodeURIComponent(path.slice('/api/threads/'.length)) && !data.archived && !data.archived_at : Array.isArray(data);
  if (!valid) throw new Error('读取结果不完整');
  return kind === 'page' ? { rows: data, nextCursor: payload.nextCursor ?? null } : data;
}

export function createMobileBoardReads() {
  const store = createRetainedSelection({ revision: () => 0, initial: {}, cacheLimit: 0, project: state => state.data });
  return {
    select: store.select, subscribe: store.subscribe, dispose: store.dispose,
    read(api, path, kind) {
      return store.run('board', async ({ signal, readStep, commit }) => {
        const payload = await readStep(() => api(path, { signal }));
        commit({ path, state: 'ok', data: boardData(payload, path, kind) });
      }, { replace: true, onError: (error, { commit }) => {
        const previous = store.snapshot(), offline = isOfflineError(error);
        commit({ path, state: offline ? 'offline' : 'error', data: offline && previous?.path === path ? previous.data : null });
      } });
    },
  };
}
