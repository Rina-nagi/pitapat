import { createRetainedSelection } from './retainedSelection.js';

export function createFileReadSelection(selection, initial, request, { ready, failed, formatError = error => error, ignoreAbort = false } = {}) {
  const store = createRetainedSelection({ revision: () => selection, initial, project: ({ selection, data, loading, error }) => ({ ...selection, data, loading, error }) });
  store.select(selection, { patch: initial });
  return {
    dispose: store.dispose,
    start(listener) {
      listener(store.snapshot()); store.subscribe(listener);
      if (!request) return;
      return store.run('file', async ({ signal, readStep, commit }) => {
        const data = await readStep(() => request(signal));
        commit(data, { loading: false, error: initial.error });
        await readStep(() => ready?.(data));
      }, { onError(error, { publish }) {
        if (ignoreAbort && error?.name === 'AbortError') return;
        failed?.(error);
        publish({ loading: false, error: formatError(error) });
      } });
    },
  };
}
