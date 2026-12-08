import { createRetainedSelection } from './retainedSelection.js';

export function createDevicePrerequisitesRead(client) {
  const store = createRetainedSelection({ revision: () => 0, initial: {}, project: state => state.data });
  return {
    subscribe: store.subscribe, dispose: store.dispose,
    select: active => store.select(active ? client : null, { reset: true }),
    read() {
      return store.run('prerequisites', async ({ signal, readStep, commit }) => {
        const data = await readStep(() => client.api('/api/device/prerequisites', { cache: 'no-store', signal }));
        commit(data);
      }, { onError: (_, { commit }) => commit(null) });
    },
  };
}