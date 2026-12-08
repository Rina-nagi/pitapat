import { createRetainedSelection } from './retainedSelection.js';
import { loginCopy } from './login-text.js';

export const emptyModelList = { models: [], loading: false, listError: '' };

export function createModelListStore(client, provider) {
  const store = createRetainedSelection({ revision: () => client?.revision(), initial: emptyModelList, cacheLimit: 0,
    project: state => ({ models: state.data ?? emptyModelList.models, loading: state.readKind !== null, listError: state.listError }) });
  return {
    snapshot: store.snapshot, subscribe: store.subscribe, dispose: store.dispose,
    read() {
      store.select(provider, { reset: true, patch: { listError: client ? '' : loginCopy.modelUnavailable } });
      if (!client) return;
      return store.run('models', async ({ readStep, commit }) => {
        const { models } = await readStep(() => client.api(`/api/login/models?provider=${encodeURIComponent(provider)}`, { cache: 'no-store' }));
        commit(models);
      }, { onError: (_, { publish }) => publish({ listError: loginCopy.modelUnavailable }) });
    },
  };
}
