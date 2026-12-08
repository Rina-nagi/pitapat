import { createRetainedSelection } from './retainedSelection.js';

async function readModels(client, providers, signal) {
  const listed = providers.filter(provider => (provider.loggedIn === true || provider.custom === true) && provider.authTypes?.includes('api_key'));
  return Object.fromEntries(await Promise.all(listed.map(async provider => {
    try {
      const response = await client.api(`/api/login/models?provider=${encodeURIComponent(provider.id)}`, { cache: 'no-store', signal });
      return [provider.id, response.models || []];
    } catch { return [provider.id, []]; }
  })));
}

export function createDeviceKeysRead(client, manageable) {
  const store = createRetainedSelection({ revision: () => client.revision?.(), initial: {}, project: state => state.data });
  return {
    subscribe: store.subscribe, dispose: store.dispose,
    read() {
      store.select(client, { reset: true });
      return store.run('keys', async ({ signal, readStep, commit }) => {
        const value = await readStep(() => client.api('/api/login/providers', { cache: 'no-store', signal }));
        const data = manageable ? { ...value, models: await readStep(() => readModels(client, value.providers, signal)) } : value;
        commit({ client, data });
      }, { onError: (_, { commit }) => commit({ client, data: 'error' }) });
    },
  };
}
