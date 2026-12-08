import { createRetainedSelection } from './retainedSelection.js';

export function createConversationSelectionReader(selection, read, { failure = error => error.message } = {}) {
  const store = createRetainedSelection({ revision: () => selection, initial: { error: '' }, cacheLimit: 1,
    project: ({ data, dataSelection, readingSelection, error }) => ({ data, selection: dataSelection, reading: readingSelection !== null, error }),
  });
  store.select(selection, { waiting: true });
  return {
    dispose: store.dispose,
    start(listener) {
      if (listener) { listener(store.snapshot()); store.subscribe(listener); }
      return store.run('conversation', async ({ signal, readStep, commit }) => {
        const data = await readStep(() => read(signal));
        commit(data, { error: '' });
      }, { onError(error, { publish }) { publish({ error: failure(error) }); } });
    },
  };
}
