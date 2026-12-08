import { createRetainedSelection } from './retainedSelection.js';

export function createDeliveryFlowReader(api, enabled = true) {
  const store = createRetainedSelection({ revision: () => api, initial: { error: null }, cacheLimit: 0,
    project: ({ data, error, readingSelection }) => ({ data, error, reading: readingSelection !== null }) });
  store.select(api);
  const read = () => enabled && store.run('delivery-flow', async ({ readStep, commit }) => {
    const data = await readStep(() => api('/api/delivery-flow'));
    commit(data, { error: null });
  }, { replace: true, onError: (error, { publish }) => publish({ error }) });
  return {
    read, subscribe: store.subscribe, snapshot: store.snapshot, dispose: store.dispose,
    async save(body) {
      if (!enabled) throw new Error('连接恢复后再保存。');
      store.select(api);
      await api('/api/main-agent/delivery-flow', { method: 'PUT', body });
      await read();
      if (store.snapshot().error) throw new Error('保存已收到，但新设置没能读回，请重新读取后确认。');
    },
  };
}
