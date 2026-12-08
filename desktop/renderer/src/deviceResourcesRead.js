import { createRetainedSelection } from './retainedSelection.js';

export function createDeviceResourcesRead(client, revision) {
  const store = createRetainedSelection({ revision: () => client.revision?.(), initial: {}, project: state => state.data });
  const result = data => ({ client, revision, data });
  return {
    subscribe: store.subscribe, dispose: store.dispose,
    select: active => store.select(active ? client : null, { reset: true }),
    read() {
      return store.run('resources', async ({ signal, readStep, commit }) => {
        const data = await readStep(() => client.api('/api/device/resources', { cache: 'no-store', signal }));
        commit(result(data));
      }, { onError: (_, { commit }) => commit(result({ disk: null, memory: null })) });
    },
  };
}
