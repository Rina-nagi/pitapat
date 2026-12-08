import { createDeviceReadSelection } from './deviceReadSelection.js';

export function createScopedRendererRead(client, selection, request) {
  const store = createDeviceReadSelection(client, { initial: { error: null }, project: ({ data, error }) => ({ data, error }) });
  store.select(selection);
  return {
    snapshot: store.snapshot, dispose: store.dispose,
    subscribe(listener) {
      let previous = store.snapshot();
      return store.subscribe(next => {
        if (next.data === previous.data && next.error === previous.error) return;
        previous = next;
        listener(next);
      });
    },
    read() {
      return store.run('selection', async ({ signal, readStep, commit }) => {
        commit(await request(readStep, signal));
      }, { failure: error => ({ error }) });
    },
  };
}
