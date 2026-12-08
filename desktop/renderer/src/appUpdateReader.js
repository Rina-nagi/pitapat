import { createRetainedSelection } from './retainedSelection.js';

export const emptyAppUpdate = { update: null, updateError: '' };

export function createAppUpdateReader(bridge) {
  const store = createRetainedSelection({ revision: () => bridge, initial: emptyAppUpdate, cacheLimit: 0,
    project: ({ update, updateError }) => ({ update, updateError }) });
  store.select(bridge);
  const accept = update => store.select(bridge, { patch: { update, updateError: '' } });
  const unsubscribe = bridge?.getAppUpdate && bridge.onAppUpdate?.(accept);
  return {
    snapshot: store.snapshot, subscribe: store.subscribe, receive: accept,
    read() {
      if (!bridge?.getAppUpdate) return;
      return store.run('app-update', async ({ readStep, commit }) => {
        const value = await readStep(() => bridge.getAppUpdate());
        commit(value, { update: value, updateError: '' });
      }, { replace: true });
    },
    check() {
      if (!bridge?.checkAppUpdate) return;
      store.select(bridge, { patch: { updateError: '' } });
      return store.run('app-update-check', async ({ readStep, commit }) => {
        const value = await readStep(() => bridge.checkAppUpdate());
        commit(value, { update: value, updateError: '' });
      }, { replace: true, onError: (error, { publish }) => publish({ updateError: error.message }) });
    },
    dispose() { unsubscribe?.(); store.dispose(); },
  };
}