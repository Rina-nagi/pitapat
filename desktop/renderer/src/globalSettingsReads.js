import { createRetainedSelection } from './retainedSelection.js';
import { boardApiErrorMessage } from './board/board-api-error.js';

export const emptyHub = { hub: null, hubError: '' };
export function createHubSettingsReader(bridge) {
  const store = createRetainedSelection({ revision: () => bridge, initial: { ...emptyHub, receipt: null }, cacheLimit: 0,
    project: ({ hub, hubError, receipt }) => ({ hub, hubError, receipt }) });
  store.select(bridge);
  const accepted = hub => ({ hub, hubError: '', receipt: {} });
  const receive = hub => store.update(accepted(hub));
  const unsubscribe = bridge?.getHub && bridge.onHubEvent(receive);
  return {
    snapshot: store.snapshot, subscribe: store.subscribe, receive,
    error(hubError) { store.update({ hubError }); },
    read() {
      if (!bridge?.getHub) return;
      const { receipt } = store.snapshot();
      store.update({ hubError: '' });
      return store.run('hub', async ({ readStep, commit }) => {
        const reply = await readStep(() => bridge.getHub());
        if (!reply.ok) throw Error(reply.error.message);
        commit(reply.value, accepted(reply.value));
      }, { replace: true, onError(error, { publish }) { if (store.snapshot().receipt === receipt) publish({ hubError: error.message }); } });
    },
    dispose() { unsubscribe?.(); store.dispose(); },
  };
}

export const emptyMainAgent = { mainAgent: null, mainError: '' };
export function createMainAgentSettingsReader(api, enabled, initial) {
  const store = createRetainedSelection({ revision: () => api, initial, cacheLimit: 0,
    project: ({ mainAgent, mainError }) => ({ mainAgent, mainError }) });
  store.select(api);
  const read = () => {
    if (!enabled) return;
    return store.run('main-agent', async ({ readStep, commit }) => {
      const value = await readStep(() => api('/api/main-agent'));
      commit(value, { mainAgent: value, mainError: '' });
    }, { replace: true, onError: (error, { publish }) => publish({ mainError: boardApiErrorMessage(error, '读取失败') }) });
  };
  return {
    snapshot: store.snapshot, subscribe: store.subscribe, dispose: store.dispose, read,
    async save(workspace) {
      store.select(api, { patch: { mainError: '' } });
      try {
        const result = await api('/api/main-agent', { method: 'PUT', body: { workspace } });
        store.select(api, { patch: { mainAgent: result } });
      } catch (error) {
        await read();
        store.update({ mainError: boardApiErrorMessage(error, '保存失败') });
      }
    },
  };
}
